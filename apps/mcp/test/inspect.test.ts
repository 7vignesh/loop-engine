/// <reference types="bun" />
/**
 * `init`, `status`, and `history` end-to-end: the real entry point against
 * temp projects whose loop state is written by a real on-disk engine, the
 * same way the MCP server writes it.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LoopEngine, loadConfig, openDatabase } from "@loop-engine/core";
import { STDERR_TAIL_LINES, stderrTail } from "../src/cli/inspect.js";

const SERVER = resolve(import.meta.dir, "../src/server.ts");
const PASS = process.platform === "win32" ? "cmd /c echo ok" : "echo ok";
const FAIL =
  process.platform === "win32"
    ? `cmd /c "echo first-line 1>&2 & echo boom-at-the-end 1>&2 & exit 3"`
    : `sh -c 'echo first-line >&2; echo boom-at-the-end >&2; exit 3'`;

let dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "le-inspect-"));
  dirs.push(dir);
  return dir;
}

function run(cmd: string, args: string[], cwd: string): void {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${result.stderr}`);
}

function cli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SERVER, ...args], {
    encoding: "utf8",
    env: { ...process.env, LOOP_ENGINE_PROJECT_ROOT: "", LOOP_ENGINE_DB_PATH: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Engine on the database the CLI will read, configured from the project's loop-engine.json. */
function engineFor(projectRoot: string, dbPath?: string): LoopEngine {
  const { config, projectRoot: root } = loadConfig(projectRoot);
  return new LoopEngine({
    projectRoot: root,
    config,
    ...(dbPath !== undefined ? { db: openDatabase({ projectRoot: root, path: dbPath }) } : {}),
  });
}

/**
 * A git project with a three-milestone loop: M1 done, M2 active with a failing
 * gate and an uncommitted change, M3 waiting on M2, plus two memories.
 */
async function populate(dir: string, dbPath?: string): Promise<void> {
  writeFileSync(
    join(dir, "loop-engine.json"),
    JSON.stringify({ version: 1, gates: { test: { command: PASS, order: 1 } } }),
  );
  run("git", ["init", "-q"], dir);
  run("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "."], dir);
  run(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
    dir,
  );

  const engine = engineFor(dir, dbPath);
  try {
    engine.start({
      goal: "Ship auth",
      milestones: [
        { key: "M1", name: "JWT login" },
        { key: "M2", name: "Refresh rotation", validateCommand: FAIL },
        { key: "M3", name: "Role based access" },
      ],
      maxIterations: 5,
    });

    engine.checkpoint({ summary: "wrote login", filesTouched: ["src/login.ts"] });
    expect((await engine.runGates()).passed).toBe(true);
    engine.markDone({ milestoneKey: "M1" });

    writeFileSync(join(dir, "loop-engine.json"), JSON.stringify({ version: 1, gates: { test: PASS } }) + "\n");
    writeFileSync(join(dir, "refresh.ts"), "export {};\n");
    engine.checkpoint({ milestoneKey: "M2", summary: "started refresh", nextAction: "fix rotation" });
    await engine.runGates({ milestoneKey: "M2" });
    await engine.runValidate({ milestoneKey: "M2" });

    engine.remember({ content: "Refresh tokens rotate on every use", kind: "decision", tags: ["auth"], pinned: true });
    engine.remember({ content: "Login lives in src/login.ts", kind: "built" });
  } finally {
    engine.close();
  }
}

afterEach(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Windows: bun:sqlite can hold the WAL file briefly after close. Temp dirs are disposable.
    }
  }
  dirs = [];
});

describe("loop-engine status", () => {
  it("shows goal, milestone states, iteration count, and the failing gate's stderr tail", async () => {
    const dir = tempDir();
    await populate(dir);

    const out = cli(["status", "--project", dir]);

    expect(out.code).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.stdout).toContain("Goal: Ship auth");
    expect(out.stdout).toContain("Loop: active, 1/3 milestones done");
    expect(out.stdout).toContain("\n    done     M1  JWT login\n");
    expect(out.stdout).toContain("> active   M2  Refresh rotation  (current, iteration 1 / 5)");
    expect(out.stdout).toContain("pending  M3  Role based access  (waiting on M2)");
    expect(out.stdout).toContain("Latest gates (M2):");
    expect(out.stdout).toMatch(/PASS {2}test /);
    expect(out.stdout).toMatch(/FAIL {2}validate:M2 {2}\(exit 3, \d+ms\)/);
    expect(out.stdout).toContain("| boom-at-the-end");
    expect(out.stdout).toContain("Last checkpoint (#1): started refresh");
    expect(out.stdout).toMatch(/git: 1 modified, 1 untracked; 1 file changed/);
    expect(out.stdout).toContain("next: fix rotation");
  });

  it("resolves the project from a subdirectory via loop-engine.json", async () => {
    const dir = tempDir();
    await populate(dir);
    const sub = join(dir, "nested");
    mkdirSync(sub);

    const out = cli(["status", "--project", sub]);

    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Goal: Ship auth");
  });

  it("reads LOOP_ENGINE_DB_PATH", async () => {
    const dir = tempDir();
    const dbPath = join(tempDir(), "elsewhere.db");
    await populate(dir, dbPath);

    expect(cli(["status", "--project", dir]).code).toBe(1);

    const out = cli(["status", "--project", dir], { LOOP_ENGINE_DB_PATH: dbPath });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Goal: Ship auth");
  });

  it("reports a missing database without creating one", () => {
    const dir = tempDir();
    const out = cli(["status", "--project", dir]);

    expect(out.code).toBe(1);
    expect(out.stderr).toContain("No loop state for");
    expect(existsSync(join(dir, ".loop-engine"))).toBe(false);
  });

  it("reports when no loop is active", async () => {
    const dir = tempDir();
    await populate(dir);
    const engine = engineFor(dir);
    engine.setLoopStatus("abandoned");
    engine.close();

    const out = cli(["status", "--project", dir]);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('No active loop for');
    expect(out.stderr).toContain('Most recent: "Ship auth" (abandoned)');
  });
});

describe("loop-engine history", () => {
  it("lists checkpoints with git summaries, gate runs, and memories", async () => {
    const dir = tempDir();
    await populate(dir);

    const out = cli(["history", "--project", dir]);

    expect(out.code).toBe(0);
    expect(out.stdout).toContain("M1  JWT login  [done]");
    expect(out.stdout).toContain("#1");
    expect(out.stdout).toContain("files (reported): src/login.ts");
    expect(out.stdout).toContain("git: 0 modified, 0 untracked; no diff against HEAD");
    expect(out.stdout).toContain("M2  Refresh rotation  [active]");
    expect(out.stdout).toContain("M loop-engine.json");
    expect(out.stdout).toContain("? refresh.ts");
    expect(out.stdout).toMatch(/FAIL {2}validate:M2/);
    expect(out.stdout).toContain("M3  Role based access  [pending]\n  (no checkpoints)");
    expect(out.stdout).toContain("Memories:\n  * decision: Refresh tokens rotate on every use [auth]");
    expect(out.stdout).toContain("  - built: Login lives in src/login.ts");
    // markDone records its own `built` memory.
    expect(out.stdout).toContain("  - built: JWT login — completed and gate-verified.");
  });

  it("--milestone limits output to one milestone", async () => {
    const dir = tempDir();
    await populate(dir);

    const out = cli(["history", "--project", dir, "--milestone", "M2"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("M2  Refresh rotation");
    expect(out.stdout).not.toContain("M1  JWT login");

    const bad = cli(["history", "--project", dir, "--milestone", "M9"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('Unknown milestone "M9". Milestones: M1, M2, M3');
  });

  it("reports non-git checkpoints", async () => {
    const dir = tempDir();
    const engine = engineFor(dir);
    engine.start({ goal: "No repo", milestones: [{ key: "A", name: "a" }] });
    engine.checkpoint({ summary: "did a" });
    engine.close();

    const out = cli(["history", "--project", dir]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("git: not a git repository");
    expect(out.stdout).toContain("Memories:\n  (none recorded)");
  });
});

describe("init → status", () => {
  it("a project initialised by the CLI is readable by status once a loop starts", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "go.mod"), "module x\n");

    expect(cli(["init", "--project", dir, "--yes"]).code).toBe(0);
    expect(cli(["status", "--project", dir]).code).toBe(1);

    const engine = engineFor(dir);
    engine.start({ goal: "Go service", milestones: [{ key: "M1", name: "Handler" }] });
    engine.close();

    const out = cli(["status", "--project", dir]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Goal: Go service");
    expect(out.stdout).toContain("> pending  M1  Handler  (current, iteration 0 / 10)");
    expect(out.stdout).toContain("(no gate runs yet)");
  });
});

describe("stderrTail", () => {
  it("keeps the last lines and marks the cut", () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const tail = stderrTail(text);

    expect(tail.startsWith("… (truncated)\n")).toBe(true);
    expect(tail.split("\n")).toHaveLength(STDERR_TAIL_LINES + 1);
    expect(tail.endsWith("line 19")).toBe(true);
  });

  it("leaves short output alone", () => {
    expect(stderrTail("one\ntwo\n")).toBe("one\ntwo");
  });
});
