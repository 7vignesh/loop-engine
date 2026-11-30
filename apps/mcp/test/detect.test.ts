/// <reference types="bun" />
/**
 * Toolchain detection against real temp directories.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLoopConfig } from "@loop-engine/core";
import { detectProject } from "../src/cli/detect.js";

let dir: string;

function project(files: Record<string, string | object>): string {
  dir = mkdtempSync(join(tmpdir(), "le-detect-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ALL_SCRIPTS = { typecheck: "tsc", build: "tsc -b", test: "vitest", lint: "eslint ." };

describe("detectProject: package.json", () => {
  it("defaults to npm and turns only declared scripts into gates", () => {
    const result = detectProject(project({ "package.json": { scripts: { test: "vitest", dev: "vite" } } }));

    expect(result.toolchains.map((t) => t.label)).toEqual(["package.json (npm)"]);
    expect(result.config.gates).toEqual({ test: { command: "npm run test", order: 30 } });
  });

  it("orders typecheck, build, test, lint and makes lint non-blocking", () => {
    const result = detectProject(project({ "package.json": { scripts: ALL_SCRIPTS }, "bun.lock": "" }));

    expect(result.config.gates).toEqual({
      typecheck: { command: "bun run typecheck", order: 10 },
      build: { command: "bun run build", order: 20 },
      test: { command: "bun run test", order: 30 },
      lint: { command: "bun run lint", order: 40, blocking: false },
    });
    expect(parseLoopConfig(result.config).gates.map((g) => g.name)).toEqual([
      "typecheck",
      "build",
      "test",
      "lint",
    ]);
  });

  it.each([
    ["bun.lockb", "bun"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
  ])("detects the package manager from %s", (lockfile, pm) => {
    const result = detectProject(project({ "package.json": { scripts: { test: "x" } }, [lockfile]: "" }));
    expect(result.config.gates?.["test"]).toEqual({ command: `${pm} run test`, order: 30 });
  });

  it("prefers the packageManager field over lockfiles", () => {
    const result = detectProject(
      project({
        "package.json": { packageManager: "pnpm@9.1.0", scripts: { test: "x" } },
        "yarn.lock": "",
      }),
    );
    expect(result.toolchains[0]?.label).toBe("package.json (pnpm)");
  });

  it("skips npm's placeholder test script", () => {
    const result = detectProject(
      project({ "package.json": { scripts: { test: 'echo "Error: no test specified" && exit 1' } } }),
    );
    expect(result.config.gates).toEqual({});
  });

  it("reports invalid package.json instead of guessing", () => {
    expect(() => detectProject(project({ "package.json": "{ nope" }))).toThrow(/package.json is not valid JSON/);
  });
});

describe("detectProject: other toolchains", () => {
  it("python: gates only for tools the pyproject mentions, run through uv when locked", () => {
    const result = detectProject(
      project({
        "pyproject.toml": '[project]\nname = "x"\n[dependency-groups]\ndev = ["pytest>=8", "ruff"]\n',
        "uv.lock": "",
      }),
    );

    expect(result.toolchains[0]?.label).toBe("pyproject.toml (uv)");
    expect(result.config.gates).toEqual({
      test: { command: "uv run pytest", order: 30 },
      lint: { command: "uv run ruff check .", order: 40, blocking: false },
    });
  });

  it("python: does not match a tool name inside another word", () => {
    const result = detectProject(project({ "pyproject.toml": '[project]\nname = "notpytesting"\n' }));
    expect(result.config.gates).toEqual({});
  });

  it("rust: cargo check, test, clippy", () => {
    const result = detectProject(project({ "Cargo.toml": '[package]\nname = "x"\n' }));
    expect(Object.keys(result.config.gates ?? {})).toEqual(["typecheck", "test", "lint"]);
    expect(result.config.gates?.["test"]).toEqual({ command: "cargo test", order: 30 });
  });

  it("go: build, test, vet", () => {
    const result = detectProject(project({ "go.mod": "module x\n" }));
    expect(result.config.gates).toEqual({
      build: { command: "go build ./...", order: 20 },
      test: { command: "go test ./...", order: 30 },
      lint: { command: "go vet ./...", order: 40, blocking: false },
    });
  });

  it("prefixes gate names when several toolchains are present", () => {
    const result = detectProject(
      project({ "package.json": { scripts: { test: "x" } }, "go.mod": "module x\n" }),
    );
    expect(Object.keys(result.config.gates ?? {})).toEqual([
      "node:test",
      "go:build",
      "go:test",
      "go:lint",
    ]);
  });

  it("finds nothing in an empty directory", () => {
    const result = detectProject(project({}));
    expect(result.toolchains).toEqual([]);
    expect(result.config).toEqual({ version: 1, gates: {}, maxIterations: 10 });
  });

  it("is deterministic", () => {
    const root = project({ "package.json": { scripts: ALL_SCRIPTS }, "Cargo.toml": "" });
    expect(JSON.stringify(detectProject(root))).toBe(JSON.stringify(detectProject(root)));
  });
});
