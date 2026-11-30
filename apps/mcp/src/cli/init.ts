/**
 * `loop-engine init`: detect the toolchain, write loop-engine.json, and
 * optionally register the MCP server with a client.
 *
 * Never overwrites a loop-engine.json that already exists. When a client
 * config already exists, only the `loop-engine` entry under `mcpServers` is
 * replaced; every other key is kept.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CONFIG_FILENAME, parseLoopConfig } from "@loop-engine/core";
import { resolveProjectRoot } from "../project.js";
import { detectProject } from "./detect.js";
import type { CommandContext } from "./context.js";

/** Project-scoped MCP config file for each supported client. */
export const CLIENT_CONFIG_PATHS = {
  claude: ".mcp.json",
  cursor: join(".cursor", "mcp.json"),
  gemini: join(".gemini", "settings.json"),
  pi: join(".pi", "mcp.json"),
} as const;

export type ClientName = keyof typeof CLIENT_CONFIG_PATHS;

const SERVER_KEY = "loop-engine";

const USAGE = `Usage: loop-engine init [--project <dir>] [--yes] [--dry-run] [--client <claude|cursor|gemini|pi>]

  --project <dir>  Project to initialise (default: LOOP_ENGINE_PROJECT_ROOT, then cwd)
  -y, --yes        Write without asking
  --dry-run        Print what would be written; change nothing
  --client <name>  Also register the MCP server in that client's project config:
                   claude → .mcp.json, cursor → .cursor/mcp.json,
                   gemini → .gemini/settings.json, pi → .pi/mcp.json
`;

type PlannedWrite = { path: string; content: string; note: string };

function isClient(value: string): value is ClientName {
  return Object.hasOwn(CLIENT_CONFIG_PATHS, value);
}

function readJsonObject(path: string): Record<string, unknown> {
  const raw = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${path} is not valid JSON (${message}). Fix it or add the server by hand.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/** The stdio entry every supported client accepts under `mcpServers`. */
export function mcpServerEntry(serverEntry: string, projectRoot: string): {
  command: string;
  args: string[];
} {
  return { command: "bun", args: [serverEntry, "--project", projectRoot] };
}

function planClientWrite(
  client: ClientName,
  projectRoot: string,
  serverEntry: string,
): PlannedWrite | undefined {
  const path = join(projectRoot, CLIENT_CONFIG_PATHS[client]);
  const existing = existsSync(path) ? readJsonObject(path) : {};
  const servers = existing["mcpServers"];

  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new Error(`${path}: "mcpServers" must be an object.`);
  }

  const entry = mcpServerEntry(serverEntry, projectRoot);
  const current = (servers as Record<string, unknown> | undefined)?.[SERVER_KEY];

  if (JSON.stringify(current) === JSON.stringify(entry)) {
    return undefined;
  }

  const next = {
    ...existing,
    mcpServers: { ...(servers as Record<string, unknown> | undefined), [SERVER_KEY]: entry },
  };

  return {
    path,
    content: `${JSON.stringify(next, null, 2)}\n`,
    note: current === undefined ? "add loop-engine MCP server" : "update loop-engine MCP server",
  };
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export async function runInit(argv: readonly string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      project: { type: "string" },
      yes: { type: "boolean", short: "y", default: false },
      "dry-run": { type: "boolean", default: false },
      client: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    ctx.out(USAGE);
    return 0;
  }

  if (values.client !== undefined && !isClient(values.client)) {
    ctx.err(`Unknown --client "${values.client}". Expected one of: ${Object.keys(CLIENT_CONFIG_PATHS).join(", ")}\n`);
    return 2;
  }

  const projectRoot = resolve(resolveProjectRoot(argv));
  if (!existsSync(projectRoot)) {
    ctx.err(`Project directory does not exist: ${projectRoot}\n`);
    return 1;
  }

  const detection = detectProject(projectRoot);
  // Validate before writing: a config the engine cannot load is worse than none.
  parseLoopConfig(detection.config);

  const lines = [`Project: ${projectRoot}`];
  lines.push(
    detection.toolchains.length > 0
      ? `Detected: ${detection.toolchains.map((toolchain) => toolchain.label).join(", ")}`
      : "Detected: no known toolchain (package.json, pyproject.toml, Cargo.toml, go.mod)",
  );

  const gateNames = Object.keys(detection.config.gates ?? {});
  lines.push(`Gates: ${gateNames.length > 0 ? gateNames.join(", ") : "(none - add them to loop-engine.json)"}`);

  const writes: PlannedWrite[] = [];
  const configPath = join(projectRoot, DEFAULT_CONFIG_FILENAME);

  if (existsSync(configPath)) {
    lines.push(`Keep: ${configPath} already exists and is never overwritten`);
  } else {
    writes.push({
      path: configPath,
      content: `${JSON.stringify(detection.config, null, 2)}\n`,
      note: "create",
    });
  }

  if (values.client !== undefined) {
    const clientWrite = planClientWrite(values.client, projectRoot, ctx.serverEntry);
    if (clientWrite === undefined) {
      lines.push(`Keep: ${join(projectRoot, CLIENT_CONFIG_PATHS[values.client])} already has this server`);
    } else {
      writes.push(clientWrite);
    }
  }

  ctx.out(`${lines.join("\n")}\n`);

  if (writes.length === 0) {
    ctx.out("Nothing to write.\n");
    return 0;
  }

  for (const write of writes) {
    ctx.out(`\n${values["dry-run"] ? "Would write" : "Write"} ${write.path} (${write.note}):\n${write.content}`);
  }

  if (values["dry-run"]) {
    ctx.out("\nDry run: nothing written.\n");
    return 0;
  }

  if (!values.yes) {
    if (!ctx.interactive) {
      ctx.err("\nNot a terminal: re-run with --yes to write, or --dry-run to preview.\n");
      return 1;
    }
    if (!(await confirm(`\nWrite ${writes.length} file(s)? [y/N] `))) {
      ctx.out("Aborted: nothing written.\n");
      return 1;
    }
  }

  for (const write of writes) {
    mkdirSync(dirname(write.path), { recursive: true });
    writeFileSync(write.path, write.content, "utf8");
    ctx.out(`Wrote ${write.path}\n`);
  }

  ctx.out("\nAdd .loop-engine/ to .gitignore unless you want to commit loop state.\n");
  return 0;
}
