/// <reference types="bun" />
/**
 * Git evidence captured at checkpoint time, in a real temp directory.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PATHS, captureGitEvidence } from "../src/git-evidence.js";
import { parseLoopConfig } from "../src/config.js";
import { LoopEngine } from "../src/engine.js";
import { SAMPLE_PLAN, makeEngine } from "./helpers.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-git-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function repo(): string {
  const dir = tempDir();
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may hold a handle briefly; temp dirs are disposable.
    }
  }
});

describe("captureGitEvidence", () => {
  it("reports non-git outside a repository", () => {
    expect(captureGitEvidence(tempDir())).toEqual({ kind: "non-git" });
  });

  it("reports non-git for a directory that does not exist", () => {
    expect(captureGitEvidence(join(tempDir(), "missing"))).toEqual({ kind: "non-git" });
  });

  it("captures modified and untracked paths plus shortstat", () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "new.ts"), "export {};\n");

    const evidence = captureGitEvidence(dir);

    expect(evidence).toEqual({
      kind: "git",
      modified: ["a.txt"],
      untracked: ["src/new.ts"],
      shortstat: "1 file changed, 1 insertion(+)",
      truncated: false,
    });
  });

  it("is clean with an empty shortstat when nothing changed", () => {
    const evidence = captureGitEvidence(repo());
    expect(evidence).toEqual({
      kind: "git",
      modified: [],
      untracked: [],
      shortstat: "",
      truncated: false,
    });
  });

  it("handles a repository with no commits", () => {
    const dir = tempDir();
    git(dir, "init", "-q");
    writeFileSync(join(dir, "x.txt"), "x\n");

    const evidence = captureGitEvidence(dir);

    expect(evidence).toMatchObject({ kind: "git", untracked: ["x.txt"] });
  });

  it("ignores loop-engine's own state directory", () => {
    const dir = repo();
    mkdirSync(join(dir, ".loop-engine"));
    writeFileSync(join(dir, ".loop-engine", "loop.db"), "x");

    expect(captureGitEvidence(dir)).toMatchObject({ kind: "git", untracked: [] });
  });

  it("caps the stored paths and flags truncation", () => {
    const dir = repo();
    for (let i = 0; i < MAX_PATHS + 5; i++) {
      writeFileSync(join(dir, `f${i}.txt`), "x");
    }

    const evidence = captureGitEvidence(dir);

    expect(evidence.kind === "git" && evidence.untracked.length).toBe(MAX_PATHS);
    expect(evidence.kind === "git" && evidence.truncated).toBe(true);
  });
});

describe("checkpoint git evidence", () => {
  it("stores git evidence alongside the caller's note inside a repo", () => {
    const dir = repo();
    const { engine } = makeEngine({ version: 1, gates: {} }, dir);
    engine.start({ goal: "g", milestones: SAMPLE_PLAN });
    writeFileSync(join(dir, "a.txt"), "changed\n");

    const { iteration } = engine.checkpoint({ summary: "edited a", filesTouched: ["a.txt"] });

    expect(iteration.summary).toBe("edited a");
    expect(iteration.filesTouched).toEqual(["a.txt"]);
    expect(iteration.gitEvidence).toMatchObject({ kind: "git", modified: ["a.txt"] });
  });

  it("falls back to non-git outside a repo and still records the checkpoint", () => {
    const { engine } = makeEngine({ version: 1, gates: {} }, tempDir());
    engine.start({ goal: "g", milestones: SAMPLE_PLAN });

    const { iteration } = engine.checkpoint({ summary: "no repo" });

    expect(iteration.summary).toBe("no repo");
    expect(iteration.gitEvidence).toEqual({ kind: "non-git" });
  });

  it("skips capture when disabled", () => {
    const dir = repo();
    const engine = new LoopEngine({
      projectRoot: dir,
      config: parseLoopConfig({ version: 1, gates: {} }),
      memory: true,
      captureGitEvidence: false,
    });
    engine.start({ goal: "g", milestones: SAMPLE_PLAN });

    expect(engine.checkpoint({ summary: "x" }).iteration.gitEvidence).toBeUndefined();
    engine.close();
  });

  it("round-trips evidence through the stored iteration", () => {
    const dir = repo();
    const { engine } = makeEngine({ version: 1, gates: {} }, dir);
    engine.start({ goal: "g", milestones: SAMPLE_PLAN });
    engine.checkpoint({ summary: "clean tree" });

    const history = engine.history();
    expect(history.iterations[0]?.gitEvidence).toMatchObject({ kind: "git", modified: [] });
  });
});
