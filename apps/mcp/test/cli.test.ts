/// <reference types="bun" />
/**
 * The CLI through the real entry point: spawn `src/server.ts <command>` in a
 * temp project and check exit codes, output, and the files left behind.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SERVER = resolve(import.meta.dir, "../src/server.ts");

let dirs: string[] = [];

function tempProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "le-cli-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function cli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SERVER, ...args], {
    encoding: "utf8",
    env: { ...process.env, LOOP_ENGINE_PROJECT_ROOT: "", LOOP_ENGINE_DB_PATH: "", ...env },
    // No terminal: init must refuse to prompt.
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  dirs = [];
});

const BUN_PROJECT = {
  "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "bun test" } }),
  "bun.lock": "",
};

describe("loop-engine init", () => {
  it("--yes writes a loop-engine.json that matches the detected toolchain", () => {
    const dir = tempProject(BUN_PROJECT);
    const run = cli(["init", "--project", dir, "--yes"]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Detected: package.json (bun)");
    expect(run.stdout).toContain("Gates: typecheck, test");
    expect(readJson(join(dir, "loop-engine.json"))).toEqual({
      version: 1,
      gates: {
        typecheck: { command: "bun run typecheck", order: 10 },
        test: { command: "bun run test", order: 30 },
      },
      maxIterations: 10,
    });
  });

  it("--dry-run prints the config and writes nothing", () => {
    const dir = tempProject(BUN_PROJECT);
    const run = cli(["init", "--project", dir, "--dry-run", "--client", "cursor"]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Would write");
    expect(run.stdout).toContain('"command": "bun run test"');
    expect(run.stdout).toContain("Dry run: nothing written.");
    expect(existsSync(join(dir, "loop-engine.json"))).toBe(false);
    expect(existsSync(join(dir, ".cursor"))).toBe(false);
  });

  it("refuses to write without --yes when not attached to a terminal", () => {
    const dir = tempProject(BUN_PROJECT);
    const run = cli(["init", "--project", dir]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("re-run with --yes");
    expect(existsSync(join(dir, "loop-engine.json"))).toBe(false);
  });

  it("never overwrites an existing loop-engine.json", () => {
    const original = '{ "version": 1, "gates": { "mine": "make check" } }\n';
    const dir = tempProject({ ...BUN_PROJECT, "loop-engine.json": original });
    const run = cli(["init", "--project", dir, "--yes"]);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain("already exists and is never overwritten");
    expect(readFileSync(join(dir, "loop-engine.json"), "utf8")).toBe(original);
  });

  it.each([
    ["claude", ".mcp.json"],
    ["cursor", ".cursor/mcp.json"],
    ["gemini", ".gemini/settings.json"],
    ["pi", ".pi/mcp.json"],
  ])("--client %s registers the server in %s", (client, file) => {
    const dir = tempProject();
    const run = cli(["init", "--project", dir, "--yes", "--client", client]);

    expect(run.code).toBe(0);
    expect(readJson(join(dir, file))).toEqual({
      mcpServers: { "loop-engine": { command: "bun", args: [SERVER, "--project", dir] } },
    });
  });

  it("--client keeps other servers and settings in an existing file", () => {
    const dir = tempProject({
      ".gemini/settings.json": JSON.stringify({
        theme: "dark",
        mcpServers: { other: { command: "x" }, "loop-engine": { command: "old" } },
      }),
    });
    const run = cli(["init", "--project", dir, "--yes", "--client", "gemini"]);

    expect(run.code).toBe(0);
    expect(readJson(join(dir, ".gemini/settings.json"))).toEqual({
      theme: "dark",
      mcpServers: {
        other: { command: "x" },
        "loop-engine": { command: "bun", args: [SERVER, "--project", dir] },
      },
    });

    // A second run has nothing to change.
    expect(cli(["init", "--project", dir, "--yes", "--client", "gemini"]).stdout).toContain(
      "Nothing to write.",
    );
  });

  it("rejects an unknown client and leaves the project untouched", () => {
    const dir = tempProject(BUN_PROJECT);
    const run = cli(["init", "--project", dir, "--yes", "--client", "vim"]);

    expect(run.code).toBe(2);
    expect(run.stderr).toContain('Unknown --client "vim"');
    expect(existsSync(join(dir, "loop-engine.json"))).toBe(false);
  });

  it("refuses to edit a client config that is not valid JSON", () => {
    const dir = tempProject({ ".mcp.json": "{ broken" });
    const run = cli(["init", "--project", dir, "--yes", "--client", "claude"]);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain("is not valid JSON");
    expect(readFileSync(join(dir, ".mcp.json"), "utf8")).toBe("{ broken");
    expect(existsSync(join(dir, "loop-engine.json"))).toBe(false);
  });

  it("rejects unknown flags", () => {
    const run = cli(["init", "--force"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("--force");
  });

  it("uses LOOP_ENGINE_PROJECT_ROOT when --project is absent", () => {
    const dir = tempProject(BUN_PROJECT);
    const run = cli(["init", "--yes"], { LOOP_ENGINE_PROJECT_ROOT: dir });

    expect(run.code).toBe(0);
    expect(existsSync(join(dir, "loop-engine.json"))).toBe(true);
  });
});
