#!/usr/bin/env bun
/**
 * Loop Engine MCP server (stdio transport).
 *
 * Exposes the loop engine as tools any MCP client can call: Claude Code, Cursor,
 * Windsurf, Claude Desktop, Cline. There is no network listener and no API key —
 * the process is spawned by the client, speaks JSON-RPC over stdin/stdout, and
 * writes only to a SQLite file inside the project.
 *
 * Why stdio and not HTTP: an HTTP server would be a network-exposed endpoint
 * needing authentication and CORS decisions. stdio inherits the client's trust
 * boundary — if you can spawn the process, you already have local file access.
 *
 * The same binary is also the human CLI: `loop-engine init|status|history`. Subcommands are
 * recognised only as the first argument; anything else (including no arguments
 * or `--project <dir>`) starts the MCP server exactly as before, so existing
 * client configs keep working.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LoopEngine, loadConfig } from "@loop-engine/core";
import { fileURLToPath } from "node:url";
import { TOOLS } from "./tools.js";
import { resolveProjectRoot } from "./project.js";
import type { Command } from "./cli/context.js";

const SERVER_NAME = "loop-engine";
const SERVER_VERSION = "0.1.0";

/** Loaded lazily so starting the MCP server does not pay for CLI-only code. */
const COMMANDS: Record<string, () => Promise<Command>> = {
  init: async () => (await import("./cli/init.js")).runInit,
  status: async () => (await import("./cli/inspect.js")).runStatus,
  history: async () => (await import("./cli/inspect.js")).runHistory,
};

async function runCommand(name: string, argv: readonly string[]): Promise<number> {
  const load = COMMANDS[name];
  if (load === undefined) {
    throw new Error(`unknown command: ${name}`);
  }
  const command = await load();
  return command(argv, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    serverEntry: fileURLToPath(import.meta.url),
  });
}

async function serve(): Promise<void> {
  const startDir = resolveProjectRoot(process.argv.slice(2));
  const { config, projectRoot, configPath, found } = loadConfig(startDir);

  // stderr only. stdout is the JSON-RPC channel — a stray console.log there
  // corrupts the protocol stream and the client disconnects with a parse error.
  process.stderr.write(
    `[${SERVER_NAME}] project: ${projectRoot}\n` +
      `[${SERVER_NAME}] config: ${found ? configPath : "none (using defaults, no gates)"}\n` +
      `[${SERVER_NAME}] gates: ${
        config.gates.length > 0 ? config.gates.map((gate) => gate.name).join(", ") : "(none)"
      }\n`,
  );

  const engine = new LoopEngine({ projectRoot, config });
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      // Cast the config: the SDK's generic inference over a dynamic tool list
      // recurses too deep (TS2589). Each handler re-validates its own args.
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
      } as never,
      // The SDK's generic inference over a dynamic tool list does not narrow to
      // each tool's own shape; every handler re-validates with its own zod schema
      // before touching the engine, so the cast is contained and safe.
      (async (args: Record<string, unknown>) =>
        tool.handler(args ?? {}, engine)) as never,
    );
  }

  const shutdown = (): void => {
    engine.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  process.stderr.write(`[${SERVER_NAME}] ready — ${TOOLS.length} tools registered\n`);
}

const [first, ...rest] = process.argv.slice(2);

if (first !== undefined && Object.hasOwn(COMMANDS, first)) {
  runCommand(first, rest).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`loop-engine ${first}: ${message}\n`);
      process.exitCode = 1;
    },
  );
} else {
  serve().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${SERVER_NAME}] fatal: ${message}\n`);
    process.exit(1);
  });
}
