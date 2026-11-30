/** What a CLI subcommand gets from the entry point. Injected so tests can capture output. */
export type CommandContext = {
  out: (text: string) => void;
  err: (text: string) => void;
  /** True when stdin and stdout are a terminal, so prompting is possible. */
  interactive: boolean;
  /** Absolute path of the server entry file, used in generated MCP configs. */
  serverEntry: string;
};

export type Command = (argv: readonly string[], ctx: CommandContext) => Promise<number>;
