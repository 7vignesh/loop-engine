/**
 * Project root resolution, shared by the MCP server and the CLI subcommands.
 */

/**
 * Resolve the project to operate on.
 *
 * Precedence: explicit `--project` flag, then `LOOP_ENGINE_PROJECT_ROOT`, then the
 * process working directory. MCP clients differ in what cwd they hand a spawned
 * server, so the flag exists for configs that need to be explicit.
 */
export function resolveProjectRoot(argv: readonly string[]): string {
  const flagIndex = argv.indexOf("--project");

  if (flagIndex !== -1) {
    const value = argv[flagIndex + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error("--project requires a directory path");
    }
    return value;
  }

  const fromEnv = process.env["LOOP_ENGINE_PROJECT_ROOT"]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }

  return process.cwd();
}
