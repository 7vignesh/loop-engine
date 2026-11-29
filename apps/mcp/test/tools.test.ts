/// <reference types="bun" />
/**
 * Tool handlers against a real in-memory engine. The engine is not mocked:
 * the behaviour worth testing is engine refusals coming back through guard()
 * as readable isError responses rather than thrown exceptions.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoopEngine, parseLoopConfig } from "@loop-engine/core";
import { TOOLS, findTool } from "../src/tools.js";
import type { ToolResponse } from "../src/format.js";

const PASS = process.platform === "win32" ? "cmd /c echo ok" : "echo ok";
const FAIL =
  process.platform === "win32"
    ? `cmd /c "echo boom 1>&2 & exit 3"`
    : `sh -c 'echo boom >&2; exit 3'`;

let engine: LoopEngine | undefined;
let dir: string | undefined;

afterEach(() => {
  engine?.close();
  engine = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function makeEngine(testCommand: string = PASS): LoopEngine {
  // Real directory: gate commands spawn with it as cwd.
  dir = mkdtempSync(join(tmpdir(), "le-mcp-"));
  engine = new LoopEngine({
    projectRoot: dir,
    memory: true,
    config: parseLoopConfig({ version: 1, gates: { test: { command: testCommand } } }),
  });
  return engine;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResponse> {
  const tool = findTool(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  if (engine === undefined) throw new Error("no engine");
  return tool.handler(args, engine);
}

const text = (res: ToolResponse): string => res.content.map((c) => c.text).join("\n");

describe("tool registry", () => {
  it("exposes the 14 loop tools with unique names", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "loop_start", "loop_plan", "loop_status", "loop_resume", "loop_preflight",
      "loop_checkpoint", "loop_gate", "loop_validate", "loop_done", "loop_skip",
      "loop_remember", "loop_recall", "loop_history", "loop_pause",
    ]);
  });

  it("never accepts a shell command as input", () => {
    for (const tool of TOOLS) {
      expect(Object.keys(tool.inputSchema)).not.toContain("command");
    }
  });
});

describe("tool handlers", () => {
  it("runs a milestone end to end through the tools", async () => {
    makeEngine();
    const plan = [{ key: "M1", name: "login" }, { key: "M2", name: "logout" }];

    expect((await call("loop_start", { goal: "auth", milestones: plan })).isError).toBeUndefined();
    expect((await call("loop_checkpoint", { summary: "wrote login" })).isError).toBeUndefined();

    const gate = await call("loop_gate");
    expect(gate.isError).toBeUndefined();

    const done = await call("loop_done", { summary: "POST /login" });
    expect(done.isError).toBeUndefined();
    expect(text(done)).toContain("M1 (login) is done");
    expect(text(done)).toContain("Next: M2");

    expect(text(await call("loop_status"))).toContain("M2");
  });

  it("returns engine refusals as isError with the engine's message", async () => {
    makeEngine();
    await call("loop_start", { goal: "auth", milestones: [{ key: "M1", name: "login" }] });

    const noWork = await call("loop_done");
    expect(noWork.isError).toBe(true);
    expect(text(noWork)).toContain("no recorded iterations");

    await call("loop_checkpoint", { summary: "work" });
    const neverRun = await call("loop_done");
    expect(neverRun.isError).toBe(true);
    expect(text(neverRun)).toContain("never run: test");
  });

  it("reports gate failure output and refuses done while red", async () => {
    makeEngine(FAIL);
    await call("loop_start", { goal: "auth", milestones: [{ key: "M1", name: "login" }] });
    await call("loop_checkpoint", { summary: "work" });

    const gate = await call("loop_gate");
    expect(text(gate)).toContain("boom");

    const done = await call("loop_done");
    expect(done.isError).toBe(true);
    expect(text(done)).toContain("failing gate(s): test");
  });

  it("refuses work on a milestone whose dependency is unfinished", async () => {
    makeEngine();
    await call("loop_start", {
      goal: "auth",
      milestones: [{ key: "M1", name: "login" }, { key: "M2", name: "logout" }],
    });

    const res = await call("loop_checkpoint", { summary: "too early", milestoneKey: "M2" });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('Cannot work on "M2" yet');
  });

  it("rejects invalid arguments without throwing", async () => {
    makeEngine();
    const res = await call("loop_start", { goal: "" });
    expect(res.isError).toBe(true);
  });

  it("errors cleanly when no loop is active", async () => {
    makeEngine();
    const res = await call("loop_status");
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("No active loop");
  });
});
