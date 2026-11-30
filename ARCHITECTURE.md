# Architecture

loop-engine is a state machine and evidence store for an external coding agent. The agent does the thinking. The engine records what happened, runs the commands that prove it, and refuses state changes the evidence does not support. The engine makes no LLM calls and no network calls, and it has no provider layer.

This document describes the code as it is now. [`docs/HANDOFF.md`](./docs/HANDOFF.md) has the original design notes and the bug history. They were written before the extraction, so they use StackForge names.

## Layers

```
┌──────────────────────────────────────────────────────────┐
│  Coding agent (Claude Code / Cursor / Windsurf / …)      │
│  Plans, writes code, decides what to do next.            │
└───────────────────────┬──────────────────────────────────┘
                        │ MCP over stdio (JSON-RPC)
┌───────────────────────▼──────────────────────────────────┐
│  apps/mcp  (@loop-engine/mcp)                            │
│  server.ts  subcommand dispatch, else MCP over stdio     │
│  tools.ts   14 tools: zod-parse args → engine → format   │
│  format.ts  text the model reads: verdict first, raw     │
│             failure output included                      │
│  cli/       init, status, history for a human terminal   │
└───────────────────────┬──────────────────────────────────┘
                        │ plain method calls
┌───────────────────────▼──────────────────────────────────┐
│  packages/loop-core  (@loop-engine/core)                 │
│  engine.ts         LoopEngine: every rule and refusal    │
│  db/state-store.ts StateStore: persistence + invariants, │
│                    dependency resolution, FTS5 memory    │
│  db/database.ts    open, WAL, migrations                 │
│  db/rows.ts        row ↔ domain mapping                  │
│  gates/runner.ts   subprocess execution, tree kill       │
│  git-evidence.ts   git status/diff at checkpoint time    │
│  config*.ts        loop-engine.json schema + discovery   │
└───────────────────────┬──────────────────────────────────┘
                        │
              <project>/.loop-engine/loop.db
```

**All rules live in the engine.** `apps/mcp` only translates calls. The CLI is a second translation layer over the same `LoopEngine`, so the two interfaces cannot disagree about what is allowed. A new rule goes in `LoopEngine`, never in a tool handler or a CLI command.

## Data model

There is one SQLite file per project. On open, the database is set to `journal_mode = WAL`, `foreign_keys = ON`, and `busy_timeout = 5000`.

| Table | Contents | Mutability |
|-------|----------|------------|
| `loops` | goal, status (`active` `paused` `done` `failed` `abandoned`), project root, iteration cap | status changes |
| `milestones` | key, name, position, status, `depends_on` (JSON array of keys), `validate_command`, existence verdict, `completed_at` | status changes |
| `iterations` | numbered passes of work per milestone: summary, files touched, tokens, next action, git evidence (JSON) | append-only |
| `gate_runs` | name, command, passed, exit code, stdout/stderr (tail-truncated), duration, timed out, linked iteration | append-only |
| `memories` + `memories_fts` | decisions, facts, patterns, `built` capabilities, gotchas, with an FTS5 index kept in sync by triggers | merged on identical content |

Migrations are append-only and versioned with `PRAGMA user_version`. Each one runs once, inside a transaction. Migration 2 added `depends_on` and backfilled existing rows with the sequential default. Migration 3 added the nullable `iterations.git_evidence`, so iterations recorded before it have no evidence.

Every SQL statement uses bound parameters, because milestone keys and search terms come from an LLM. Search text is escaped into a quoted FTS5 phrase set, so FTS5 operators in agent text are treated as plain words.

## Milestone state machine

```
pending ──checkpoint──▶ active ──blocking gate fails──▶ blocked
   │                      │  ▲                             │
   │                      │  └────────gates pass───────────┘
   │                      └──markDone (evidence)──▶ done
   └──────────────────skip (reason)───────────────▶ skipped
```

| Transition | Where | Guard |
|-----------|-------|-------|
| `pending` → `active` | `StateStore.recordIteration` (via `checkpoint`) | All dependencies are `done` or `skipped`. The iteration cap is not reached. |
| `active` → `blocked` | `LoopEngine.runGates` | A blocking gate failed. |
| `blocked` → `active` | `LoopEngine.runGates` | The suite passed. |
| → `done` | `LoopEngine.markDone` | See the evidence rules below. |
| → `skipped` | `LoopEngine.skipMilestone` | A non-empty reason, recorded as a `decision` memory. |
| loop → `done` | `closeLoopIfFinished` (after `markDone` or `skipMilestone`) | No milestone is left open. |

### Evidence rules for `markDone`

`markDone` refuses unless all of these hold:

1. The milestone is not already `done`.
2. It has at least one recorded iteration.
3. Every blocking gate in the config has been run for this milestone. A gate that was never run is not a pass.
4. Every blocking gate passed on its latest run. Earlier failures don't count against it once it passes.
5. If the milestone has a `validateCommand`, its latest `validate:<key>` run passed.

There is no `force` parameter. An agent that could set one would set it, and the rules would stop meaning anything. Non-blocking gates are recorded but are never checked here. Completing a milestone writes a `built` memory, which `preflight` later searches.

### Dependencies (the DAG)

`resolveDependencies` turns a plan into a dependency map:

- Leaving out `dependsOn` makes the milestone depend on the previous one in the plan, so an ordinary plan runs in sequence without extra configuration.
- `dependsOn: []` marks the milestone as independent, so it can run in parallel.
- `dependsOn: [keys]` uses exactly those keys. They must exist, must not include the milestone itself, and must not form a cycle. Cycle errors give the path, and they say when the sequential default is what closed the cycle, because that edge isn't visible in the plan.

`checkpoint` calls `assertDependenciesMet`. Its error names each unmet prerequisite and its status, and suggests finishing it, re-planning with an explicit `dependsOn`, or skipping it. A `skipped` dependency counts as satisfied. Skipping is an explicit decision, and treating it as unmet would deadlock the plan.

### Choosing the current milestone

`getCurrentMilestone` is used whenever a call doesn't name a milestone:

1. **In-flight work comes first.** Milestones that are `active` or `blocked` rank above anything pending. Without this, a blocked milestone disappeared and the engine moved on to the next one (bug 3 in HANDOFF).
2. **Within in-flight work, `active` beats `blocked`.** If an agent deliberately moved to an independent milestone, the pointer doesn't keep dragging it back. `markDone` refuses a blocked milestone anyway.
3. **Otherwise, the first pending milestone by position whose dependencies are met.** A pending milestone with unmet dependencies is never returned, and `status().waitingOnDependencies` lists those milestones with the reason.

`loop_plan` can re-plan a loop that is in progress. Milestones are matched by key, so history stays attached. A re-plan that would drop a milestone with recorded iterations is rejected.

## Git evidence

`filesTouched` on a checkpoint is what the agent says it changed. `captureGitEvidence` (`git-evidence.ts`) records what git sees at the same moment, so a reader can compare the two. `checkpoint` stores the result as JSON in `iterations.git_evidence`, next to the agent's summary.

- **Two subprocesses.** `git status --porcelain=v2 --branch -z --untracked-files=all` gives modified paths (staged or unstaged, with renames reported under the new path), untracked paths, and whether `HEAD` exists. `git diff --shortstat HEAD` gives the line counts. In a repository with no commits, the diff runs against the index instead.
- **Fallback.** Outside a work tree, with no `git` on `PATH`, or when the project directory does not exist, the evidence is `{ "kind": "non-git" }` and the checkpoint is still recorded. Git never blocks a checkpoint.
- **Bounds.** Each path list is capped at 200 entries (`truncated: true` when cut). `.loop-engine/` is excluded, because the engine's own database is not evidence of the agent's work.
- **Cost.** The two spawns dominate checkpoint latency. In one Windows benchmark run with capture on, checkpoint p50 went from about 3 ms to 167 ms. `LoopEngineOptions.captureGitEvidence: false` turns capture off. The benchmark uses it so it keeps measuring the SQLite commit.
- **Bun 1.3.0 workaround.** A `spawnSync` that fails with ENOENT because the cwd is missing makes later `spawnSync` calls in the same process fail with `Out of memory`. The capture checks that the directory exists before spawning.

The evidence is a snapshot of the working tree, not a per-iteration delta. Changes left uncommitted from earlier iterations show up again until they are committed.

## Memory store (FTS5)

`memories` holds the text. `memories_fts` is a contentless FTS5 table (`content=''`, tokenizer `porter unicode61`) over `content` and `tags`. Insert, update, and delete triggers on `memories` keep it in sync, so no code path writes the index directly.

- **Writes.** `remember` merges into an existing row when the same content, kind, and loop scope already exist. Tags are unioned and `pinned` is sticky. Agents restate things, and a row per restatement would bury the useful entries.
- **Search.** `toFtsQuery` splits the query on anything that is not a letter, digit, or `_`, quotes each token, and joins them with `OR`. FTS5 operators in agent text therefore become plain words and cannot break the `MATCH`. Results are scoped to the active loop plus project-wide entries (`loop_id IS NULL`), and ordered pinned first, then by `bm25` (lower is better). A query with no searchable tokens falls back to the most recent entries.
- **Preflight.** `preflight` searches `built` memories for the milestone name plus the terms the agent is about to create. Two or more hits containing one of those terms literally give `BUILT`, one gives `PARTIAL`, and none gives `UNBUILT`. A hit on the milestone's own name alone does not count.
- **Recall at resume.** `resume()` includes up to 25 recent memories, pinned first.

## Gates

A gate is a shell command from `loop-engine.json`. Exit code 0 is a pass. Anything else is a failure, and the captured output is attached to it.

- **Order:** gates run by `order`, then by name. The suite stops at the first blocking failure and reports the remaining gates as skipped, so cheap checks fail fast.
- **Timeouts:** a timeout kills the whole process tree. POSIX uses a detached process group and `kill(-pid)`, and Windows uses `taskkill /T /F`. The timeout flag is checked before the exit code is interpreted, because `taskkill` reports an exit code where POSIX reports a signal.
- **Output:** captured output keeps the tail (default 8,000 characters per stream), because compilers and test runners print their summary last.
- **Security:** no MCP tool accepts a command. Callers can only name a gate that exists in the developer-controlled config, so a prompt-injected agent cannot use the server to run arbitrary commands.

## Durability and crash recovery

Every statement autocommits or runs inside an explicit transaction, so nothing is held uncommitted between engine calls. Iterations and gate runs are only ever appended. Plans and migrations run in transactions. Status changes are single `UPDATE`s. A process killed between two calls therefore leaves the database at the last completed call.

One gap remains. `checkpoint` writes the iteration and then flips `pending` to `active` as two separate statements. A crash between them leaves a recorded iteration on a milestone that still says `pending`. That state is consistent, because the next `checkpoint` or `runGates` treats the milestone as current, and nothing is lost or duplicated. Wrapping `recordIteration` in a transaction would close the gap.

On restart, `openDatabase` opens the same file in WAL mode, and SQLite replays committed WAL frames. `resume()` then rebuilds everything a fresh session needs from the tables: the goal, the current milestone and its status, the last iteration's `nextAction`, the latest gate results, recent iterations, and up to 25 recent memories.

Re-applying a step after a crash is refused, not doubled:

- A repeated `markDone` throws `already done`, and `completed_at` is written once.
- A repeated `checkpoint` adds a new numbered iteration and counts against the cap. It never overwrites an earlier one.
- `start` during an active loop is refused by the one-active-loop rule, which is per project root and checked against disk.

`packages/loop-core/test/recovery.test.ts` checks these guarantees on a real database file. It crashes after every step of a 4-milestone plan, then checks the raw rows: each milestone is `done` exactly once, with exactly 4 iterations and 4 `built` memories.

**Windows note:** `bun:sqlite` releases file handles in a finalizer, after `close()`. Tests and the benchmark therefore run a GC and retry before deleting temp directories. This affects cleanup only, never data.

## MCP server

- **Project root:** chosen from `--project <dir>`, then `LOOP_ENGINE_PROJECT_ROOT`, then the working directory. `loadConfig` walks up from there to find `loop-engine.json`. Without a config the server runs with no gates.
- **Transport:** stdio. Diagnostics go only to stderr, because a stray write to stdout corrupts the JSON-RPC stream.
- **Tools:** each tool supplies a zod shape, and the SDK turns it into the JSON Schema the client sees. The `.describe()` text on each field is what the agent reads. The handler parses its arguments again before calling the engine. The `registerTool` config is cast once, to stop SDK generic inference from hitting TS2589 on the dynamic tool list.
- **Errors:** `guard()` turns a `LoopError` or `StateError` into an `isError` response that carries the engine's message unchanged. Those messages tell the agent what to do next, so the agent can correct itself instead of retrying blindly.

## CLI

The `loop-engine` and `loop-engine-mcp` bins both run `apps/mcp/dist/server.js`. `server.ts` checks only the first argument. If it is `init`, `status`, or `history`, the matching module in `src/cli/` is loaded with a dynamic import and runs. Anything else, including no arguments and `--project <dir>`, starts the MCP server exactly as before, so existing client configs keep working. The MCP path never loads CLI code.

Each command parses its flags with `node:util` `parseArgs` in strict mode, so a mistyped flag is an error and not a silent no-op. Commands write through an injected `CommandContext` (`out`, `err`, `interactive`, `serverEntry`) and return an exit code.

- **`init`** (`cli/init.ts`, `cli/detect.ts`). The detector reads manifests and never runs anything, so the same directory always gives the same config.
  - `package.json`: the `packageManager` field wins, then `bun.lock`/`bun.lockb`, `pnpm-lock.yaml`, and `yarn.lock`, then npm. Gates are created only for declared `typecheck`, `build`, `test`, and `lint` scripts. npm's placeholder `test` script is skipped.
  - `pyproject.toml`: `mypy`, `pytest`, and `ruff` gates when the file names them. Commands get a `uv run` or `poetry run` prefix when that tool's lockfile exists.
  - `Cargo.toml` gives `cargo check`, `cargo test`, and `cargo clippy`. `go.mod` gives `go build`, `go test`, and `go vet`.
  - Gates are ordered typecheck (10), build (20), test (30), lint (40), and lint is non-blocking. With more than one toolchain, gate names get a toolchain prefix (`node:test`, `go:test`).
  - The result is validated with `parseLoopConfig` before anything is written, and an existing `loop-engine.json` is never overwritten.
  - `--client` merges a `mcpServers["loop-engine"]` stdio entry into the client's project config (`.mcp.json`, `.cursor/mcp.json`, `.gemini/settings.json`, or `.pi/mcp.json`) and keeps every other key. It refuses to edit a file that is not valid JSON.
  - Without `--yes`, `init` asks for confirmation in a terminal and refuses when not attached to one. `--dry-run` prints the planned files and writes nothing.
- **`status` and `history`** (`cli/inspect.ts`). Both are read-only. They resolve the project the same way the server does (`--project`, `LOOP_ENGINE_PROJECT_ROOT`, cwd, then walking up to `loop-engine.json`), because loops are keyed by project root. They honour `LOOP_ENGINE_DB_PATH`. A missing database is reported, not created. WAL mode lets them read while an MCP server holds the same file open.
  - `status` shows each milestone's state, `iteration n / maxIterations` for the current one, the latest gate runs, and the last checkpoint's git evidence. Failing gates show the last 8 lines (at most 600 characters) of stderr, and the full output stays in `gate_runs`.
  - `history` shows every checkpoint with its reported files, git evidence, and the gate runs linked to it, followed by the recorded memories.

## Testing

| Suite | Scope |
|-------|-------|
| `loop-core/test/config.test.ts` | Config parsing, gate shorthand, ordering, discovery |
| `loop-core/test/state-store.test.ts` | Invariants, append-only history, re-planning, FTS5 memory, injection-safe search |
| `loop-core/test/dependencies.test.ts` | Sequential default, guard, cycles, parallel work |
| `loop-core/test/engine.test.ts` | Every engine rule, especially the `markDone` refusals |
| `loop-core/test/gates.test.ts` | Real subprocesses: exit codes, timeouts, fail-fast, truncation |
| `loop-core/test/recovery.test.ts` | Disk-backed lifecycle, evidence, crash/resume cycles |
| `mcp/test/tools.test.ts` | Tool handlers against a real engine, refusals as `isError` |
| `loop-core/test/git-evidence.test.ts` | Real temp git repos: modified/untracked/shortstat, no-commit repo, non-git and missing dirs, truncation, checkpoint storage |
| `mcp/test/stdio.test.ts` | The real server over stdio, through the SDK client |
| `mcp/test/detect.test.ts` | Toolchain detection for each manifest and package manager, determinism |
| `mcp/test/cli.test.ts` | `init` through the real entry point: `--yes`, `--dry-run`, `--client` merging, refusals |
| `mcp/test/inspect.test.ts` | `status` and `history` against on-disk loop state in temp git projects, `LOOP_ENGINE_DB_PATH`, `init` → `status` |

The gate tests spawn real processes on purpose. A mocked exit code would prove nothing about the thing gates exist to check.

## Benchmarks

`bench/loop-bench.ts` (`bun run bench`) measures the state layer on real WAL-mode SQLite files: per-milestone transition latency, dependency resolution and topological scheduling of a fixed 50-milestone DAG, and cold-open resume from a database that was never closed. Gate subprocess time is excluded. Results are in the README, and the raw data is in `bench/results/loop-bench.json`.

## Decisions not to reverse without a reason

These are carried over from HANDOFF §7 and still hold:

- No `force` on `markDone`.
- No LLM anywhere in `loop-core`. If verification needs a model, it goes behind a gate command the user configures.
- MCP tools never accept a shell command.
- Rules go in the engine, not in an interface.
- Gate output truncation keeps the tail.
- `skipped` satisfies a dependency.
- Iterations and gate runs are append-only.
