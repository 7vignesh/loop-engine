/**
 * Git evidence for checkpoints.
 *
 * `filesTouched` is self-reported by the agent. This captures what git actually
 * sees at checkpoint time, so a reader can compare the claim with the working
 * tree. Outside a git repository (or without a git binary) the result is
 * `{ kind: "non-git" }` and the checkpoint proceeds without it.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { DEFAULT_DB_DIRNAME } from "./db/database.js";

export type GitEvidence =
  | { kind: "non-git" }
  | {
      kind: "git";
      /** Tracked files with staged or unstaged changes (renames report the new path). */
      modified: string[];
      /** Files git does not track yet. */
      untracked: string[];
      /** `git diff --shortstat HEAD`, e.g. "2 files changed, 10 insertions(+)". Empty when clean. */
      shortstat: string;
      /** True when the path lists were cut at {@link MAX_PATHS}. */
      truncated: boolean;
    };

/** Bound on stored paths per list, so a large checkout cannot bloat the database. */
export const MAX_PATHS = 200;

const GIT_TIMEOUT_MS = 10_000;

function git(cwd: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });

  if (result.error !== undefined || result.status !== 0) {
    return undefined;
  }

  return result.stdout;
}

/** Loop Engine's own state directory is never evidence of the agent's work. */
function isOwnState(path: string): boolean {
  return path === DEFAULT_DB_DIRNAME || path.startsWith(`${DEFAULT_DB_DIRNAME}/`);
}

export function captureGitEvidence(cwd: string): GitEvidence {
  // Bun 1.3.0: a spawnSync that fails with ENOENT (missing cwd) makes later
  // spawnSync calls in the same process fail with "Out of memory". Never spawn
  // into a directory that does not exist.
  if (!existsSync(cwd)) {
    return { kind: "non-git" };
  }

  // One call answers "is this a repo", "does HEAD exist", and "what changed".
  // It exits non-zero outside a work tree. Spawns are the cost of a checkpoint
  // (tens of ms each on Windows), so keep the count at two.
  const porcelain = git(cwd, [
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
  ]);
  if (porcelain === undefined) {
    return { kind: "non-git" };
  }

  const modified: string[] = [];
  const untracked: string[] = [];
  let hasHead = true;
  const entries = porcelain.split("\0");

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    let path: string | undefined;

    if (entry.startsWith("# branch.oid ")) {
      hasHead = entry !== "# branch.oid (initial)";
    } else if (entry.startsWith("? ")) {
      path = entry.slice(2);
      if (!isOwnState(path)) untracked.push(path);
      continue;
    } else if (entry.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      path = entry.split(" ").slice(8).join(" ");
    } else if (entry.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path, then the original path as the next entry
      path = entry.split(" ").slice(9).join(" ");
      i++;
    } else if (entry.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      path = entry.split(" ").slice(10).join(" ");
    }

    if (path !== undefined && !isOwnState(path)) {
      modified.push(path);
    }
  }

  // A repository with no commits has no HEAD; diff against the index instead.
  const shortstat = (git(cwd, ["diff", "--shortstat", ...(hasHead ? ["HEAD"] : [])]) ?? "").trim();

  return {
    kind: "git",
    modified: modified.slice(0, MAX_PATHS),
    untracked: untracked.slice(0, MAX_PATHS),
    shortstat,
    truncated: modified.length > MAX_PATHS || untracked.length > MAX_PATHS,
  };
}
