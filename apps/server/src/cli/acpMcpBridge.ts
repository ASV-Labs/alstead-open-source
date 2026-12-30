import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";

import { runAcpMcpCliFastPath, runPublicMcpCliFastPath } from "../mcp/AcpMcpStdioBridge.ts";

/**
 * `haven acp-mcp-bridge` — internal stdio MCP server that ACP agents spawn.
 *
 * The Haven server injects this command (with per-session endpoint and
 * credential environment variables) into `session/new` so every ACP agent
 * reaches the alstead toolkit through ACP's required stdio MCP transport.
 * The credential stays in the environment, never on the command line.
 *
 * Real invocations dispatch through the bin.ts fast path before the CLI
 * graph loads; these definitions keep the commands wired for help and for
 * anything that drives the full CLI programmatically.
 */
export const acpMcpBridgeCommand = Command.make("acp-mcp-bridge").pipe(
  Command.withDescription("Bridge Workshop's MCP endpoint to stdio for ACP agents."),
  Command.unlisted,
  Command.withHandler(() => Effect.promise(() => runAcpMcpCliFastPath("acp-mcp-bridge", []))),
);

/** Terminal fallback for ACP agents that do not expose injected MCP servers. */
export const acpMcpCallCommand = Command.make("acp-mcp-call", {
  tool: Argument.String("tool"),
  argumentsJson: Argument.String("arguments-json"),
}).pipe(
  Command.withDescription("Call one Workshop MCP tool from an ACP agent terminal."),
  Command.unlisted,
  Command.withHandler(({ tool, argumentsJson }) =>
    Effect.promise(() => runAcpMcpCliFastPath("acp-mcp-call", [tool, argumentsJson])),
  ),
);

const publicUrlFlag = Flag.String("url").pipe(
  Flag.optional,
  Flag.withDescription(
    "Workshop /mcp URL (defaults to ALSTEAD_WORKSHOP_MCP_URL or WORKSHOP_MCP_URL).",
  ),
);

const publicTokenEnvFlag = Flag.String("token-env").pipe(
  Flag.optional,
  Flag.withDescription(
    "Environment variable holding the scoped bearer token (defaults to ALSTEAD_WORKSHOP_MCP_TOKEN or WORKSHOP_MCP_TOKEN).",
  ),
);

const buildPublicMcpArgs = (flags: {
  readonly url: Option.Option<string>;
  readonly tokenEnv: Option.Option<string>;
  readonly extra?: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  ...(Option.isSome(flags.url) ? ["--url", flags.url.value] : []),
  ...(Option.isSome(flags.tokenEnv) ? ["--token-env", flags.tokenEnv.value] : []),
  ...(flags.extra ?? []),
];

/** Public stdio MCP bridge for external desktop/bot agents (Grokbot, Duet, Dot, Claude Desktop, Cursor). */
export const mcpBridgeCommand = Command.make("mcp-bridge", {
  url: publicUrlFlag,
  tokenEnv: publicTokenEnvFlag,
}).pipe(
  Command.withDescription(
    "Run a stdio MCP server forwarding to a Workshop /mcp endpoint using a scoped bearer token.",
  ),
  Command.withHandler((flags) =>
    Effect.promise(() => runPublicMcpCliFastPath("mcp-bridge", buildPublicMcpArgs(flags))).pipe(
      Effect.asVoid,
    ),
  ),
);

/** Public one-shot MCP tool caller for shell-only external agents and scripts. */
export const mcpCallCommand = Command.make("mcp-call", {
  url: publicUrlFlag,
  tokenEnv: publicTokenEnvFlag,
  tool: Argument.String("tool").pipe(Argument.withDescription("MCP tool name to invoke.")),
  argumentsJson: Argument.String("arguments-json").pipe(
    Argument.optional,
    Argument.withDescription("JSON object of tool arguments (defaults to '{}')."),
  ),
}).pipe(
  Command.withDescription("Call one Alstead Workshop MCP tool and print JSON to stdout."),
  Command.withHandler((flags) =>
    Effect.promise(() =>
      runPublicMcpCliFastPath(
        "mcp-call",
        buildPublicMcpArgs({
          url: flags.url,
          tokenEnv: flags.tokenEnv,
          extra: [
            flags.tool,
            ...(Option.isSome(flags.argumentsJson) ? [flags.argumentsJson.value] : []),
          ],
        }),
      ),
    ).pipe(Effect.asVoid),
  ),
);
