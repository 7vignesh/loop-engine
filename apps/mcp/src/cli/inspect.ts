/**
 * `loop-engine status` and `loop-engine history`: read loop state for a human.
 *
 * Both read the same database the MCP server writes (`.loop-engine/loop.db`, or
 * `LOOP_ENGINE_DB_PATH`). The project root is resolved exactly like the server
 * does it (`--project`, `LOOP_ENGINE_PROJECT_ROOT`, cwd, then walking up to
 * loop-engine.json), because loops are keyed by project root. A missing
 * database is reported instead of being created.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  LoopEngine,
  loadConfig,
  resolveDatabasePath,
  type GateRun,
  type Iteration,
  type Loop,
  type MemoryEntry,
} from "@loop-engine/core";
import { resolveProjectRoot } from "../project.js";
import type { CommandContext } from "./context.js";

/** Lines of stderr shown per failing gate. The full output is in the database. */
export const STDERR_TAIL_LINES = 8;
/** Characters of stderr shown per failing gate, after the line cut. */
export const STDERR_TAIL_CHARS = 600;

const STATUS_USAGE = `Usage: loop-engine status [--project <dir>]

Shows the active loop: goal, milestone states, iteration count, and the latest
gate results (with the tail of stderr for failures).
`;

const HISTORY_USAGE = `Usage: loop-engine history [--project <dir>] [--milestone <key>]

Shows checkpoints per milestone (summary, files, git diff summary, gate runs)
and the recorded memories for the active loop.
`;

type Opened = { engine: LoopEngine; loop: Loop };

/** Open the engine for the project, or explain why there is nothing to show. */
function open(argv: readonly string[], ctx: CommandContext): Opened | number {
  const { config, projectRoot } = loadConfig(resolveProjectRoot(argv));
  const dbPath = resolveDatabasePath(projectRoot);

  if (!existsSync(dbPath)) {
    ctx.err(
      `No loop state for ${projectRoot} (expected ${dbPath}).\n` +
        `Start a loop from your MCP client with loop_start, or set LOOP_ENGINE_DB_PATH.\n`,
    );
    return 1;
  }

  const engine = new LoopEngine({ projectRoot, config });
  const loop = engine.getActiveLoop();

  if (loop === undefined) {
    const last = engine.listLoops()[0];
    ctx.err(
      `No active loop for ${projectRoot}.` +
        (last !== undefined ? ` Most recent: "${last.goal}" (${last.status}).` : "") +
        "\n",
    );
    engine.close();
    return 1;
  }

  return { engine, loop };
}

/** Keep the tail of stderr: test runners and compilers print the summary last. */
export function stderrTail(stderr: string): string {
  const lines = stderr.trimEnd().split(/\r?\n/);
  let tail = lines.slice(-STDERR_TAIL_LINES).join("\n");
  let cut = lines.length > STDERR_TAIL_LINES;

  if (tail.length > STDERR_TAIL_CHARS) {
    tail = tail.slice(-STDERR_TAIL_CHARS);
    cut = true;
  }

  return cut ? `… (truncated)\n${tail}` : tail;
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function formatGate(run: GateRun): string {
  const verdict = run.passed ? "PASS" : "FAIL";
  const detail = run.passed
    ? `${run.durationMs}ms`
    : `${run.timedOut ? "timed out" : `exit ${run.exitCode}`}, ${run.durationMs}ms`;
  const lines = [`  ${verdict}  ${run.name}  (${detail})  ${run.command}`];

  if (!run.passed && run.stderr.trim().length > 0) {
    lines.push(indent(stderrTail(run.stderr), "        | "));
  }

  return lines.join("\n");
}

function formatGit(iteration: Iteration): string | undefined {
  const git = iteration.gitEvidence;
  if (git === undefined) return undefined;
  if (git.kind === "non-git") return "git: not a git repository";

  const parts = [`${git.modified.length} modified`, `${git.untracked.length} untracked`];
  const stat = git.shortstat.length > 0 ? `; ${git.shortstat}` : "; no diff against HEAD";
  const lines = [`git: ${parts.join(", ")}${stat}${git.truncated ? " (path list truncated)" : ""}`];

  if (git.modified.length > 0) lines.push(`  M ${git.modified.join("\n  M ")}`);
  if (git.untracked.length > 0) lines.push(`  ? ${git.untracked.join("\n  ? ")}`);

  return lines.join("\n");
}

function formatMemory(memory: MemoryEntry): string {
  const tags = memory.tags.length > 0 ? ` [${memory.tags.join(", ")}]` : "";
  return `  ${memory.pinned ? "*" : "-"} ${memory.kind}: ${memory.content}${tags}`;
}

export async function runStatus(argv: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { project: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    ctx.out(STATUS_USAGE);
    return 0;
  }

  const opened = open(argv, ctx);
  if (typeof opened === "number") return opened;
  const { engine } = opened;

  try {
    const status = engine.status();
    const waiting = new Map(
      status.waitingOnDependencies.map(({ milestone, reason }) => [milestone.id, reason.unmet]),
    );
    const keyWidth = Math.max(0, ...status.milestones.map((m) => m.key.length));

    const lines = [
      `Goal: ${status.loop.goal}`,
      `Loop: ${status.loop.status}, ${status.progress.done}/${status.progress.total} milestones done` +
        (status.tokensUsed > 0 ? `, ${status.tokensUsed} tokens reported` : ""),
      "",
      "Milestones:",
    ];

    if (status.milestones.length === 0) {
      lines.push("  (no plan yet)");
    }

    for (const milestone of status.milestones) {
      const isCurrent = milestone.id === status.current?.id;
      const notes: string[] = [];
      if (isCurrent) notes.push(`current, iteration ${status.iterationCount} / ${status.maxIterations}`);
      const unmet = waiting.get(milestone.id);
      if (unmet !== undefined) notes.push(`waiting on ${unmet.join(", ")}`);

      lines.push(
        `  ${isCurrent ? ">" : " "} ${milestone.status.padEnd(7)}  ${milestone.key.padEnd(keyWidth)}  ` +
          `${milestone.name}${notes.length > 0 ? `  (${notes.join("; ")})` : ""}`,
      );
    }

    if (status.current !== undefined) {
      lines.push("", `Latest gates (${status.current.key}):`);
      lines.push(
        status.latestGates.length > 0
          ? status.latestGates.map(formatGate).join("\n")
          : "  (no gate runs yet)",
      );

      if (status.latestIteration !== undefined) {
        const it = status.latestIteration;
        lines.push("", `Last checkpoint (#${it.number}): ${it.summary}`);
        const git = formatGit(it);
        if (git !== undefined) lines.push(indent(git, "  "));
        if (it.nextAction !== undefined) lines.push(`  next: ${it.nextAction}`);
      }
    }

    ctx.out(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    engine.close();
  }
}

export async function runHistory(argv: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      project: { type: "string" },
      milestone: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    ctx.out(HISTORY_USAGE);
    return 0;
  }

  const opened = open(argv, ctx);
  if (typeof opened === "number") return opened;
  const { engine, loop } = opened;

  try {
    const milestones = engine.status().milestones;
    const selected =
      values.milestone === undefined
        ? milestones
        : milestones.filter((milestone) => milestone.key === values.milestone);

    if (selected.length === 0 && values.milestone !== undefined) {
      ctx.err(
        `Unknown milestone "${values.milestone}". Milestones: ${milestones.map((m) => m.key).join(", ") || "(none)"}\n`,
      );
      return 1;
    }

    const lines = [`Goal: ${loop.goal}`];

    for (const milestone of selected) {
      const { iterations, gateRuns } = engine.history(milestone.key);
      lines.push("", `${milestone.key}  ${milestone.name}  [${milestone.status}]`);

      if (iterations.length === 0) {
        lines.push("  (no checkpoints)");
      }

      for (const iteration of iterations) {
        lines.push(`  #${iteration.number}  ${iteration.createdAt}  ${iteration.summary}`);
        if (iteration.filesTouched.length > 0) {
          lines.push(`      files (reported): ${iteration.filesTouched.join(", ")}`);
        }
        const git = formatGit(iteration);
        if (git !== undefined) lines.push(indent(git, "      "));
        if (iteration.nextAction !== undefined) lines.push(`      next: ${iteration.nextAction}`);

        // listGateRuns is newest first; show each iteration's runs in run order.
        const runs = gateRuns.filter((run) => run.iterationId === iteration.id).reverse();
        for (const run of runs) lines.push(indent(formatGate(run), "    "));
      }
    }

    const memories = engine.recentMemories(100);
    lines.push("", "Memories:");
    lines.push(memories.length > 0 ? memories.map(formatMemory).join("\n") : "  (none recorded)");

    ctx.out(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    engine.close();
  }
}
