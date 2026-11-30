/**
 * loop-bench — offline, reproducible benchmark of the loop engine's state layer.
 *
 * Everything runs against real SQLite files on disk (WAL mode, exactly as
 * `openDatabase` configures them in production). No network, no LLM, and no
 * gate subprocesses inside timed sections: gate *execution* cost is whatever
 * your typecheck/test commands cost, so it is excluded. Gate *recording* —
 * persisting the evidence — is included, because that is the engine's work.
 *
 * Measures:
 *  1. checkpoint    per-milestone transition latency: checkpoint + gate-run
 *                   record + markDone, each a durable SQLite commit
 *  2. dag           dependency resolution and topological scheduling of a
 *                   50-milestone DAG
 *  3. resume        cold-open crash-recovery latency: open the on-disk file in
 *                   a new connection, run migrations check, and build resume()
 *
 * Usage: bun run bench   (from the repo root; builds @loop-engine/core first)
 * Output: Markdown table on stdout, raw data in bench/results/loop-bench.json
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, arch, platform, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import {
  LoopEngine,
  StateStore,
  openDatabase,
  parseLoopConfig,
  resolveDependencies,
  type MilestoneInput,
} from "@loop-engine/core";

const ROOT = resolve(import.meta.dir);
const TMP = join(ROOT, "tmp");
const RESULTS = join(ROOT, "results", "loop-bench.json");

const MILESTONES = 50;
const CHECKPOINT_RUNS = 10; // full 50-milestone plans driven to completion
const DAG_WARMUP = 50;
const DAG_RUNS = 500;
const RESUME_WARMUP = 5;
const RESUME_RUNS = 100;

// ── helpers ────────────────────────────────────────────────────────────────

type Summary = { n: number; min: number; p50: number; p95: number; p99: number; max: number; mean: number };

function summarize(samples: number[]): Summary {
  const sorted = [...samples].sort((a, b) => a - b);
  // Nearest-rank percentile: the smallest sample with at least p% of samples ≤ it.
  const pct = (p: number): number => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] as number;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return {
    n: sorted.length,
    min: sorted[0] as number,
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    max: sorted[sorted.length - 1] as number,
    mean,
  };
}

const now = (): number => Bun.nanoseconds() / 1e6;

function freshDir(name: string): string {
  const dir = join(TMP, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A deterministic 50-milestone DAG: 5 layers of 10. Each milestone depends on
 * 1–3 milestones from the previous layer (fixed by index, no randomness), so
 * every run schedules the identical graph.
 */
function buildDag(): MilestoneInput[] {
  const layers = 5;
  const width = MILESTONES / layers;
  const plan: MilestoneInput[] = [];

  for (let layer = 0; layer < layers; layer += 1) {
    for (let i = 0; i < width; i += 1) {
      const key = `L${layer}-${i}`;
      if (layer === 0) {
        plan.push({ key, name: `milestone ${key}`, dependsOn: [] });
        continue;
      }
      const fanIn = 1 + (i % 3);
      const deps = new Set<string>();
      for (let d = 0; d < fanIn; d += 1) {
        deps.add(`L${layer - 1}-${(i + d * 3) % width}`);
      }
      plan.push({ key, name: `milestone ${key}`, dependsOn: [...deps] });
    }
  }

  return plan;
}

function countEdges(plan: readonly MilestoneInput[]): number {
  return plan.reduce((sum, milestone) => sum + (milestone.dependsOn?.length ?? 0), 0);
}

/** Kahn's algorithm over resolved dependencies; returns a valid execution order. */
function topoOrder(deps: Map<string, string[]>): string[] {
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [key, list] of deps) {
    indegree.set(key, list.length);
    for (const dep of list) {
      dependents.set(dep, [...(dependents.get(dep) ?? []), key]);
    }
  }
  const ready = [...indegree].filter(([, n]) => n === 0).map(([key]) => key);
  const order: string[] = [];
  while (ready.length > 0) {
    const key = ready.shift() as string;
    order.push(key);
    for (const next of dependents.get(key) ?? []) {
      const remaining = (indegree.get(next) as number) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (order.length !== deps.size) throw new Error("cycle in benchmark DAG");
  return order;
}

/**
 * One blocking gate named `test`. Its command is never executed: the bench
 * records gate outcomes directly so subprocess cost stays out of the numbers.
 */
const BENCH_CONFIG = parseLoopConfig({ version: 1, gates: { test: "true" } });

/**
 * Engine on a disk-backed database, opened the way production opens it.
 * Git evidence is off: bench/tmp sits inside this repo, and the numbers measure
 * SQLite, not `git status` on the surrounding checkout.
 */
function diskEngine(dir: string): LoopEngine {
  const db = openDatabase({ projectRoot: dir, path: join(dir, ".loop-engine", "loop.db") });
  return new LoopEngine({ projectRoot: dir, config: BENCH_CONFIG, db, captureGitEvidence: false });
}

/** The engine's own store, for recording gate evidence without spawning a process. */
function storeOf(engine: LoopEngine): StateStore {
  return (engine as unknown as { store: StateStore }).store;
}

// ── 1. checkpoint latency ──────────────────────────────────────────────────

function benchCheckpoint() {
  const checkpoint: number[] = [];
  const gateRecord: number[] = [];
  const done: number[] = [];
  const transition: number[] = [];
  const plan = buildDag();

  for (let run = 0; run < CHECKPOINT_RUNS; run += 1) {
    const dir = freshDir(`checkpoint-${run}`);
    const engine = diskEngine(dir);
    const store = storeOf(engine);
    engine.start({ goal: "bench", milestones: plan });

    for (let step = 0; step < MILESTONES; step += 1) {
      const current = engine.status().current;
      if (current === undefined) throw new Error("ran out of milestones early");

      const t0 = now();
      const { iteration } = engine.checkpoint({ milestoneKey: current.key, summary: `work on ${current.key}`, filesTouched: ["src/a.ts"] });
      const t1 = now();
      store.recordGateRun({
        milestoneId: current.id,
        iterationId: iteration.id,
        name: "test",
        command: "true",
        passed: true,
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        durationMs: 0,
        timedOut: false,
      });
      const t2 = now();
      engine.markDone({ milestoneKey: current.key });
      const t3 = now();

      checkpoint.push(t1 - t0);
      gateRecord.push(t2 - t1);
      done.push(t3 - t2);
      transition.push(t3 - t0);
    }

    if (engine.getActiveLoop() !== undefined) throw new Error("loop did not close");
    engine.close();
  }

  return {
    milestonesPerRun: MILESTONES,
    runs: CHECKPOINT_RUNS,
    checkpointMs: summarize(checkpoint),
    gateRecordMs: summarize(gateRecord),
    markDoneMs: summarize(done),
    transitionMs: summarize(transition),
  };
}

// ── 2. DAG scheduling ──────────────────────────────────────────────────────

function benchDag() {
  const plan = buildDag();
  const keys = plan.map((milestone) => milestone.key);
  const resolveSamples: number[] = [];
  const topoSamples: number[] = [];

  for (let i = 0; i < DAG_WARMUP + DAG_RUNS; i += 1) {
    const t0 = now();
    const deps = resolveDependencies(plan, keys);
    const t1 = now();
    const order = topoOrder(deps);
    const t2 = now();
    if (order.length !== MILESTONES) throw new Error("bad order");
    if (i >= DAG_WARMUP) {
      resolveSamples.push(t1 - t0);
      topoSamples.push(t2 - t1);
    }
  }

  // Persisted scheduling: plan the DAG into SQLite, then ask the store for the
  // next runnable milestone after each completion — the query an agent's
  // every unkeyed call hits. Includes dependency checks against disk.
  const dir = freshDir("dag");
  const engine = diskEngine(dir);
  const store = storeOf(engine);
  const tPlan0 = now();
  const { loop } = engine.start({ goal: "bench", milestones: plan });
  const planMs = now() - tPlan0;

  const nextSamples: number[] = [];
  for (let step = 0; step < MILESTONES; step += 1) {
    const t0 = now();
    const current = store.getCurrentMilestone(loop.id);
    nextSamples.push(now() - t0);
    if (current === undefined) throw new Error("scheduler returned nothing");
    store.setMilestoneStatus(current.id, "done");
  }
  engine.close();

  const resolveSummary = summarize(resolveSamples);
  const topoSummary = summarize(topoSamples);
  const totalMeanMs = resolveSummary.mean + topoSummary.mean;

  return {
    milestones: MILESTONES,
    edges: countEdges(plan),
    runs: DAG_RUNS,
    resolveDependenciesMs: resolveSummary,
    topologicalSortMs: topoSummary,
    schedulesPerSecond: 1000 / totalMeanMs,
    persistedPlanMs: planMs,
    nextMilestoneQueryMs: summarize(nextSamples),
  };
}

// ── 3. cold-open resume ────────────────────────────────────────────────────

function benchResume() {
  const dir = freshDir("resume");
  const dbPath = join(dir, ".loop-engine", "loop.db");
  const plan = buildDag();

  // Build a realistic mid-run state: half the DAG done, one in-flight
  // milestone with a failing gate, then "crash" (abandon without close()).
  {
    const engine = diskEngine(dir);
    const store = storeOf(engine);
    engine.start({ goal: "bench", milestones: plan });
    for (let step = 0; step < MILESTONES / 2; step += 1) {
      const current = engine.status().current as { key: string; id: string };
      const { iteration } = engine.checkpoint({ milestoneKey: current.key, summary: `work on ${current.key}` });
      store.recordGateRun({ milestoneId: current.id, iterationId: iteration.id, name: "test", command: "true", passed: true, exitCode: 0, stdout: "ok", stderr: "", durationMs: 0, timedOut: false });
      engine.markDone({ milestoneKey: current.key });
    }
    const inflight = engine.status().current as { key: string; id: string };
    const { iteration } = engine.checkpoint({ milestoneKey: inflight.key, summary: "half done", nextAction: "fix failing test" });
    store.recordGateRun({ milestoneId: inflight.id, iterationId: iteration.id, name: "test", command: "true", passed: false, exitCode: 1, stdout: "", stderr: "1 failing", durationMs: 0, timedOut: false });
    // Crash: no engine.close(). The WAL is left unchecked-pointed.
  }

  const openSamples: number[] = [];
  const resumeSamples: number[] = [];
  const totalSamples: number[] = [];
  let expectedKey: string | undefined;

  for (let i = 0; i < RESUME_WARMUP + RESUME_RUNS; i += 1) {
    const t0 = now();
    const db = openDatabase({ projectRoot: dir, path: dbPath });
    const engine = new LoopEngine({ projectRoot: dir, config: BENCH_CONFIG, db, captureGitEvidence: false });
    const t1 = now();
    const ctx = engine.resume();
    const t2 = now();

    if (ctx.progress.done !== MILESTONES / 2) throw new Error(`resume saw ${ctx.progress.done} done`);
    expectedKey ??= ctx.current?.key;
    if (ctx.current?.key !== expectedKey) throw new Error("resume pointed at a different milestone");

    if (i >= RESUME_WARMUP) {
      openSamples.push(t1 - t0);
      resumeSamples.push(t2 - t1);
      totalSamples.push(t2 - t0);
    }
    db.close();
  }

  return {
    state: { milestones: MILESTONES, done: MILESTONES / 2, inFlight: expectedKey },
    runs: RESUME_RUNS,
    openAndMigrateMs: summarize(openSamples),
    resumeQueryMs: summarize(resumeSamples),
    coldResumeTotalMs: summarize(totalSamples),
  };
}

// ── report ─────────────────────────────────────────────────────────────────

const f = (value: number): string => value.toFixed(3);

function sqliteVersion(): string {
  const db = openDatabase({ projectRoot: TMP, memory: true });
  const row = db.query<{ v: string }, []>("SELECT sqlite_version() AS v").get();
  db.close();
  return row?.v ?? "unknown";
}

/**
 * Best-effort removal of bench/tmp. On Windows, bun:sqlite releases file
 * handles in a finalizer, and the "crashed" engine is deliberately never
 * closed, so the files can stay locked briefly. bench/tmp is gitignored.
 */
async function cleanup(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    Bun.gc(true);
    try {
      rmSync(TMP, { recursive: true, force: true });
      return;
    } catch {
      await Bun.sleep(50);
    }
  }
  process.stderr.write(`[loop-bench] could not remove ${TMP}; delete it manually\n`);
}

async function main(): Promise<void> {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });

  const checkpoint = benchCheckpoint();
  const dag = benchDag();
  const resume = benchResume();

  const cpu = cpus()[0];
  const result = {
    generatedAt: new Date().toISOString(),
    environment: {
      os: `${platform()} ${release()}`,
      arch: arch(),
      cpu: cpu?.model.trim() ?? "unknown",
      cpuCount: cpus().length,
      memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      bun: Bun.version,
      sqlite: `bun:sqlite ${sqliteVersion()} (journal_mode=WAL)`,
    },
    checkpoint,
    dag,
    resume,
  };

  mkdirSync(join(ROOT, "results"), { recursive: true });
  writeFileSync(RESULTS, `${JSON.stringify(result, null, 2)}\n`);

  const env = result.environment;
  const lines = [
    `## loop-bench`,
    ``,
    `${env.os} · ${env.arch} · ${env.cpu} (${env.cpuCount} threads) · Bun ${env.bun}`,
    ``,
    `| Measurement | n | p50 (ms) | p95 (ms) | mean (ms) |`,
    `|---|---:|---:|---:|---:|`,
    `| Checkpoint (iteration commit) | ${checkpoint.checkpointMs.n} | ${f(checkpoint.checkpointMs.p50)} | ${f(checkpoint.checkpointMs.p95)} | ${f(checkpoint.checkpointMs.mean)} |`,
    `| Gate-run record | ${checkpoint.gateRecordMs.n} | ${f(checkpoint.gateRecordMs.p50)} | ${f(checkpoint.gateRecordMs.p95)} | ${f(checkpoint.gateRecordMs.mean)} |`,
    `| markDone (evidence check + commit + memory) | ${checkpoint.markDoneMs.n} | ${f(checkpoint.markDoneMs.p50)} | ${f(checkpoint.markDoneMs.p95)} | ${f(checkpoint.markDoneMs.mean)} |`,
    `| **Full milestone transition** | ${checkpoint.transitionMs.n} | ${f(checkpoint.transitionMs.p50)} | ${f(checkpoint.transitionMs.p95)} | ${f(checkpoint.transitionMs.mean)} |`,
    `| resolveDependencies (${dag.milestones} milestones, ${dag.edges} edges) | ${dag.resolveDependenciesMs.n} | ${f(dag.resolveDependenciesMs.p50)} | ${f(dag.resolveDependenciesMs.p95)} | ${f(dag.resolveDependenciesMs.mean)} |`,
    `| Topological sort (${dag.milestones} milestones) | ${dag.topologicalSortMs.n} | ${f(dag.topologicalSortMs.p50)} | ${f(dag.topologicalSortMs.p95)} | ${f(dag.topologicalSortMs.mean)} |`,
    `| Next-milestone query (on disk) | ${dag.nextMilestoneQueryMs.n} | ${f(dag.nextMilestoneQueryMs.p50)} | ${f(dag.nextMilestoneQueryMs.p95)} | ${f(dag.nextMilestoneQueryMs.mean)} |`,
    `| Cold open + migrate | ${resume.openAndMigrateMs.n} | ${f(resume.openAndMigrateMs.p50)} | ${f(resume.openAndMigrateMs.p95)} | ${f(resume.openAndMigrateMs.mean)} |`,
    `| resume() | ${resume.resumeQueryMs.n} | ${f(resume.resumeQueryMs.p50)} | ${f(resume.resumeQueryMs.p95)} | ${f(resume.resumeQueryMs.mean)} |`,
    `| **Cold crash-recovery resume (total)** | ${resume.coldResumeTotalMs.n} | ${f(resume.coldResumeTotalMs.p50)} | ${f(resume.coldResumeTotalMs.p95)} | ${f(resume.coldResumeTotalMs.mean)} |`,
    ``,
    `DAG scheduling throughput (resolve + topo sort): ${dag.schedulesPerSecond.toFixed(0)} schedules/s. Persisting the ${dag.milestones}-milestone plan: ${f(dag.persistedPlanMs)} ms.`,
    `Raw data: bench/results/loop-bench.json`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  await cleanup();
}

await main();
