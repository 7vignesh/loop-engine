/// <reference types="bun" />
/**
 * The real server over the real stdio transport: spawn `src/server.ts`, speak
 * JSON-RPC through the SDK client, and check what an MCP client actually sees.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER = resolve(import.meta.dir, "../src/server.ts");
const PASS = process.platform === "win32" ? "cmd /c echo ok" : "echo ok";

let dir: string;
let client: Client;

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<TextResult> {
  return (await client.callTool({ name, arguments: args })) as TextResult;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "le-stdio-"));
  writeFileSync(
    join(dir, "loop-engine.json"),
    JSON.stringify({ version: 1, gates: { test: PASS } }),
  );

  client = new Client({ name: "loop-engine-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER, "--project", dir],
      stderr: "ignore",
    }),
  );
});

afterAll(async () => {
  await client?.close();
  // The server process may need a moment to release the database on Windows.
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("MCP stdio server", () => {
  it("identifies itself and lists 14 tools with JSON Schema inputs", async () => {
    expect(client.getServerVersion()?.name).toBe("loop-engine");

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(14);

    const start = tools.find((tool) => tool.name === "loop_start");
    expect(start?.inputSchema.type).toBe("object");
    expect(start?.inputSchema.required).toEqual(["goal"]);
  });

  it("returns a refusal as isError over the wire", async () => {
    await callTool("loop_start", { goal: "wire test", milestones: [{ key: "M1", name: "one" }] });

    const refused = await callTool("loop_done");
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("no recorded iterations");
  });

  it("completes a milestone with gates from loop-engine.json", async () => {
    expect((await callTool("loop_checkpoint", { summary: "did it" })).isError).toBeFalsy();
    expect((await callTool("loop_gate")).isError).toBeFalsy();

    const done = await callTool("loop_done");
    expect(done.isError).toBeFalsy();
    expect(done.content[0]?.text).toContain("loop is closed");
  });
});
