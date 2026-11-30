/**
 * Deterministic toolchain detection for `loop-engine init`.
 *
 * Reads manifest files only. Nothing is executed, so the same directory always
 * produces the same config. Gates come only from what the project declares:
 * a package.json script that does not exist never becomes a gate.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoopConfigInput } from "@loop-engine/core";

export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

export type Gate = { command: string; order: number; blocking?: false };

export type Toolchain = {
  /** Short id, used to prefix gate names when more than one toolchain is found. */
  id: "node" | "python" | "rust" | "go";
  /** Human-readable description, e.g. "package.json (pnpm)". */
  label: string;
  gates: Record<string, Gate>;
};

export type Detection = {
  toolchains: Toolchain[];
  config: LoopConfigInput;
};

/** Gate name → run order. Cheap checks first so failures surface fast. */
const ORDER = { typecheck: 10, build: 20, test: 30, lint: 40 } as const;

/** Scripts we turn into gates, in run order. */
const NODE_SCRIPTS = ["typecheck", "build", "test", "lint"] as const;

/** What `npm init` writes for `test`. It always fails, so it is not a real gate. */
const NPM_PLACEHOLDER_TEST = /no test specified/;

function readText(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Lint never blocks by default, matching the starter config. */
function gate(name: keyof typeof ORDER, command: string): Gate {
  return name === "lint"
    ? { command, order: ORDER.lint, blocking: false }
    : { command, order: ORDER[name] };
}

/**
 * Package manager: the `packageManager` field wins, then lockfiles, then npm.
 * Lockfiles are checked in a fixed order so a repo with two of them is still
 * deterministic.
 */
export function detectPackageManager(dir: string, pkg: Record<string, unknown>): PackageManager {
  const declared = typeof pkg["packageManager"] === "string" ? pkg["packageManager"] : "";
  const name = declared.split("@")[0];

  if (name === "bun" || name === "pnpm" || name === "yarn" || name === "npm") {
    return name;
  }

  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

function detectNode(dir: string): Toolchain | undefined {
  const raw = readText(join(dir, "package.json"));
  if (raw === undefined) return undefined;

  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`package.json is not valid JSON: ${message}`);
  }

  if (typeof pkg !== "object" || pkg === null || Array.isArray(pkg)) {
    throw new Error("package.json must contain a JSON object");
  }

  const record = pkg as Record<string, unknown>;
  const pm = detectPackageManager(dir, record);
  const scripts =
    typeof record["scripts"] === "object" && record["scripts"] !== null
      ? (record["scripts"] as Record<string, unknown>)
      : {};

  const gates: Record<string, Gate> = {};

  for (const name of NODE_SCRIPTS) {
    const body = scripts[name];
    if (typeof body !== "string" || body.trim().length === 0) continue;
    if (name === "test" && NPM_PLACEHOLDER_TEST.test(body)) continue;
    gates[name] = gate(name, `${pm} run ${name}`);
  }

  return { id: "node", label: `package.json (${pm})`, gates };
}

/**
 * Python tools are recognised by name anywhere in pyproject.toml (dependency
 * lists or `[tool.*]` tables). The runner prefix follows the lockfile so the
 * gate uses the project's environment.
 */
function detectPython(dir: string): Toolchain | undefined {
  const text = readText(join(dir, "pyproject.toml"));
  if (text === undefined) return undefined;

  const runner = existsSync(join(dir, "uv.lock"))
    ? "uv run "
    : existsSync(join(dir, "poetry.lock"))
      ? "poetry run "
      : "";
  const mentions = (tool: string): boolean => new RegExp(String.raw`\b${tool}\b`).test(text);

  const gates: Record<string, Gate> = {};
  if (mentions("mypy")) gates["typecheck"] = gate("typecheck", `${runner}mypy .`);
  if (mentions("pytest")) gates["test"] = gate("test", `${runner}pytest`);
  if (mentions("ruff")) gates["lint"] = gate("lint", `${runner}ruff check .`);

  const tool = runner === "" ? "" : ` (${runner.trim().split(" ")[0]})`;
  return { id: "python", label: `pyproject.toml${tool}`, gates };
}

function detectRust(dir: string): Toolchain | undefined {
  if (!existsSync(join(dir, "Cargo.toml"))) return undefined;

  return {
    id: "rust",
    label: "Cargo.toml",
    gates: {
      typecheck: gate("typecheck", "cargo check --all-targets"),
      test: gate("test", "cargo test"),
      lint: gate("lint", "cargo clippy --all-targets -- -D warnings"),
    },
  };
}

function detectGo(dir: string): Toolchain | undefined {
  if (!existsSync(join(dir, "go.mod"))) return undefined;

  return {
    id: "go",
    label: "go.mod",
    gates: {
      build: gate("build", "go build ./..."),
      test: gate("test", "go test ./..."),
      lint: gate("lint", "go vet ./..."),
    },
  };
}

/**
 * Detect every toolchain in `dir` and build a loop-engine.json from them.
 *
 * With one toolchain, gates keep plain names (`test`). With several, names are
 * prefixed (`node:test`, `rust:test`) so they cannot collide, and each
 * toolchain's gates keep their relative order.
 */
export function detectProject(dir: string): Detection {
  const toolchains = [detectNode, detectPython, detectRust, detectGo]
    .map((detect) => detect(dir))
    .filter((found): found is Toolchain => found !== undefined);

  const prefix = toolchains.length > 1;
  const gates: Record<string, Gate> = {};

  for (const toolchain of toolchains) {
    for (const [name, entry] of Object.entries(toolchain.gates)) {
      gates[prefix ? `${toolchain.id}:${name}` : name] = entry;
    }
  }

  return { toolchains, config: { version: 1, gates, maxIterations: 10 } };
}
