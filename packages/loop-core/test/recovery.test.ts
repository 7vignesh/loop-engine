/// <reference types="bun" />
/**
 * Lifecycle and crash recovery on a disk-backed database.
 *
 * Every other suite uses `:memory:`. These tests open a real SQLite file,
 * drop the engine without a clean shutdown (simulating a killed process),
 * reopen it from disk, and continue. The guarantees under test:
 *
 *  - every committed transition survives the restart
 *  - resume points at the same in-flight milestone
 *  - a completed milestone is never completed twice
 *  - append-only history (iterations, gate runs) is neither lost nor duplicated
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLoopConfig, type LoopConfigInput } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { LoopEngine, LoopError } from "../src/engine.js";
import { LOOP_STATUS, MEMORY_KIND, MILESTONE_STATUS } from "../src/types.js";

let dir: string;
let dbPath: string;
/** Every connection opened by a test, including abandoned "crashed" ones. */
let open: Database[] = [];
/** Temp dirs Windows would not delete yet; retried once more after the suite. */
const leftovers: string[] = [];

function removeDir(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "le-recovery-"));
  dbPath = join(dir, ".loop-engine", "loop.db");
  open = [];
});

afterEach(() => {
  for (const db of open) {
    db.close();
  }
  open = [];
  // close() is sqlite3_close_v2: statements cached by db.transaction() keep the
  // file open until they are garbage collected, and on Windows an open file
  // cannot be deleted. Collect, and if the file is still held, retry later
  // rather than failing a test over temp-dir cleanup.
  Bun.gc(true);
  if (!removeDir(dir)) leftovers.push(dir);
});

afterAll(async () => {
  // Finalizers run asynchronously; give them a few turns to release handles.
  for (let attempt = 0; attempt < 10 && leftovers.length > 0; attempt += 1) {
    Bun.gc(true);
    await Bun.sleep(50);
    for (let i = leftovers.length - 1; i >= 0; i -= 1) {
      if (removeDir(leftovers[i] as string)) leftovers.splice(i, 1);
    }
  }
});

/**
 * A gate that passes only when `<dir>/green` exists. Lets one on-disk loop see
 * a failing and then a passing gate without changing config between restarts.
 */
function markerGate(): string {
  return process.platform === "win32"
    ? `cmd /c "if exist green (exit 0) else (echo red 1>&2 & exit 1)"`
    : `sh -c 'test -f green || { echo red >&2; exit 1; }'`;
}

const CONFIG: LoopConfigInput = {
  version: 1,
  gates: { test: { command: markerGate() } },
  maxIterations: 5,
};

function setGreen(green: boolean): void {
  const marker = join(dir, "green");
  if (green) {
    writeFileSync(marker, "");
  } else if (existsSync(marker)) {
    rmSync(marker);
  }
}

/** Open an engine on the shared on-disk database, as a fresh process would. */
function boot(): LoopEngine {
  const db = openDatabase({ projectRoot: dir, path: dbPath });
  open.push(db);
  return new LoopEngine({ projectRoot: dir, config: parseLoopConfig(CONFIG), db });
}

/**
 * Simulate a killed process: the engine is abandoned without close(), so its
 * connection never checkpoints the WAL. The next boot() opens a second
 * connection to the same file, which is what a restarted process sees.
 */
function crash(engine: LoopEngine): void {
  void engine;
}

/** Read milestone rows straight from the file, bypassing the engine. */
function rawMilestones(): Array<{ key: string; status: string; completed_at: string | null }> {
  const db = new Database(dbPath, { readonly: true });
  open.push(db);
  return db
    .query("SELECT key, status, completed_at FROM milestones ORDER BY position")
    .all() as Array<{ key: string; status: string; completed_at: string | null }>;
}

const PLAN = [
  { key: "M1", name: "schema" },
  { key: "M2", name: "api" },
  { key: "M3", name: "ui" },
  { key: "CI", name: "pipeline", dependsOn: [] as string[] },
];

describe("milestone lifecycle on disk", () => {
  it("walks pending → active → blocked → active → done and unblocks the dependent", async () => {
    const engine = boot();
    engine.start({ goal: "app", milestones: PLAN });

    const status = (key: string) => engine.history(key).milestone.status;
    expect(status("M1")).toBe(MILESTONE_STATUS.PENDING);
    expect(status("M2")).toBe(MILESTONE_STATUS.PENDING);

    engine.checkpoint({ summary: "M1 first pass" });
    expect(status("M1")).toBe(MILESTONE_STATUS.ACTIVE);

    setGreen(false);
    const red = await engine.runGates();
    expect(red.passed).toBe(false);
    expect(red.feedback).toContain("red");
    expect(status("M1")).toBe(MILESTONE_STATUS.BLOCKED);

    // M2 depends on M1; it must not start while M1 is blocked.
    expect(() => engine.checkpoint({ milestoneKey: "M2", summary: "too early" })).toThrow(
      /depends on M1 \(schema\) is blocked/,
    );
    expect(engine.status().waitingOnDependencies.map((w) => w.milestone.key)).toContain("M2");

    setGreen(true);
    const green = await engine.runGates();
    expect(green.passed).toBe(true);
    expect(status("M1")).toBe(MILESTONE_STATUS.ACTIVE);

    const done = engine.markDone({ summary: "users table" });
    expect(done.milestone.status).toBe(MILESTONE_STATUS.DONE);
    expect(done.loopComplete).toBe(false);

    // M2 is now unblocked and becomes current.
    expect(engine.status().current?.key).toBe("M2");
    expect(() => engine.checkpoint({ summary: "M2 pass" })).not.toThrow();
  });

  it("treats a skipped prerequisite as satisfied and records the decision", () => {
    const engine = boot();
    engine.start({ goal: "app", milestones: PLAN });

    const skipped = engine.skipMilestone({ milestoneKey: "M1", reason: "schema already exists" });
    expect(skipped.status).toBe(MILESTONE_STATUS.SKIPPED);
    expect(skipped.completedAt).toBeDefined();
    expect(() => engine.checkpoint({ milestoneKey: "M2", summary: "unblocked by skip" })).not.toThrow();

    const decisions = engine.recall("schema", { kind: MEMORY_KIND.DECISION });
    expect(decisions.some((hit) => hit.content.includes("schema already exists"))).toBe(true);
  });

  it("records evidence: iterations, every gate run, and a built memory on done", async () => {
    const engine = boot();
    engine.start({ goal: "app", milestones: PLAN });

    engine.checkpoint({ summary: "pass 1", filesTouched: ["db/schema.sql"], tokensUsed: 120 });
    setGreen(false);
    await engine.runGates();
    engine.checkpoint({ summary: "pass 2", nextAction: "rerun gates", tokensUsed: 80 });
    setGreen(true);
    await engine.runGates();
    engine.markDone({ summary: "users table with email index" });

    const history = engine.history("M1");
    expect(history.iterations.map((it) => it.number)).toEqual([1, 2]);
    expect(history.iterations[0]?.filesTouched).toEqual(["db/schema.sql"]);
    expect(history.gateRuns.map((run) => run.passed).sort()).toEqual([false, true]);
    // Each gate run is linked to the iteration that preceded it.
    expect(new Set(history.gateRuns.map((run) => run.iterationId)).size).toBe(2);
    expect(engine.status().tokensUsed).toBe(200);

    const built = engine.recall("users table", { kind: MEMORY_KIND.BUILT });
    expect(built).toHaveLength(1);
  });

  it("closes the loop when every milestone is done or skipped", async () => {
    const engine = boot();
    engine.start({ goal: "app", milestones: [{ key: "A", name: "a" }, { key: "B", name: "b" }] });
    setGreen(true);

    engine.checkpoint({ summary: "a" });
    await engine.runGates();
    engine.markDone();
    engine.skipMilestone({ reason: "out of scope" });

    expect(engine.listLoops()[0]?.status).toBe(LOOP_STATUS.DONE);
    expect(engine.getActiveLoop()).toBeUndefined();
  });
});

describe("crash recovery from disk", () => {
  it("resumes the same in-flight milestone after a crash with history intact", async () => {
    let engine = boot();
    engine.start({ goal: "app", milestones: PLAN });
    setGreen(true);

    engine.checkpoint({ summary: "M1 pass" });
    await engine.runGates();
    engine.markDone();

    engine.checkpoint({ summary: "M2 half done", nextAction: "add POST /users" });
    setGreen(false);
    await engine.runGates();
    crash(engine);

    engine = boot();
    const resumed = engine.resume();
    expect(resumed.current?.key).toBe("M2");
    expect(resumed.current?.status).toBe(MILESTONE_STATUS.BLOCKED);
    expect(resumed.latestIteration?.nextAction).toBe("add POST /users");
    expect(resumed.progress).toEqual({ done: 1, total: 4 });
    expect(resumed.brief.length).toBeGreaterThan(0);

    const m2 = engine.history("M2");
    expect(m2.iterations).toHaveLength(1);
    expect(m2.gateRuns).toHaveLength(1);
    expect(m2.gateRuns[0]?.passed).toBe(false);
  });

  it("never completes a milestone twice across repeated crash/resume cycles", async () => {
    setGreen(true);
    let engine = boot();
    engine.start({ goal: "app", milestones: PLAN });

    // Drive the whole plan, crashing after every step. A step that already
    // took effect before the crash must not take effect again on resume.
    const completedAt = new Map<string, string>();

    for (let guard = 0; guard < 20; guard += 1) {
      const loop = engine.getActiveLoop();
      if (loop === undefined) break;

      const current = engine.status().current;
      if (current === undefined) break;

      engine.checkpoint({ summary: `work on ${current.key}` });
      crash(engine);
      engine = boot();

      await engine.runGates();
      crash(engine);
      engine = boot();

      const { milestone } = engine.markDone();
      completedAt.set(milestone.key, milestone.completedAt ?? "");
      crash(engine);
      engine = boot();

      // Retrying the same completion after resume is refused, not repeated.
      // After the final milestone the loop itself is closed, which refuses too.
      expect(() => engine.markDone({ milestoneKey: milestone.key })).toThrow(LoopError);
      if (engine.getActiveLoop() !== undefined) {
        expect(() => engine.markDone({ milestoneKey: milestone.key })).toThrow(
          `Milestone "${milestone.key}" is already done.`,
        );
      }
    }

    const rows = rawMilestones();
    expect(rows.map((row) => row.key)).toEqual(["M1", "M2", "M3", "CI"]);
    expect(rows.every((row) => row.status === MILESTONE_STATUS.DONE)).toBe(true);
    // completed_at was written once and never rewritten by a later resume.
    for (const row of rows) {
      expect(row.completed_at).toBe(completedAt.get(row.key) ?? null);
    }

    // One built memory per milestone: no duplicates from replays.
    const db = new Database(dbPath, { readonly: true });
    open.push(db);
    const built = db
      .query("SELECT COUNT(*) AS n FROM memories WHERE kind = 'built'")
      .get() as { n: number };
    const iterations = db.query("SELECT COUNT(*) AS n FROM iterations").get() as { n: number };
    expect(built.n).toBe(4);
    expect(iterations.n).toBe(4);
    expect(engine.listLoops()[0]?.status).toBe(LOOP_STATUS.DONE);
  });

  it("keeps the one-active-loop invariant across a restart", () => {
    const engine = boot();
    engine.start({ goal: "first", milestones: PLAN });
    crash(engine);

    const restarted = boot();
    expect(restarted.getActiveLoop()?.goal).toBe("first");
    expect(() => restarted.start({ goal: "second", milestones: PLAN })).toThrow(/already active/);
  });

  it("does not lose a committed checkpoint when the process dies right after it", () => {
    const engine = boot();
    engine.start({ goal: "app", milestones: PLAN });
    engine.checkpoint({ summary: "committed before crash" });
    crash(engine);

    const rows = rawMilestones();
    expect(rows[0]).toMatchObject({ key: "M1", status: MILESTONE_STATUS.ACTIVE });

    const restarted = boot();
    expect(restarted.history("M1").iterations.map((it) => it.summary)).toEqual([
      "committed before crash",
    ]);
    // Iteration numbering continues from disk rather than restarting at 1.
    expect(restarted.checkpoint({ summary: "after restart" }).iteration.number).toBe(2);
  });
});
