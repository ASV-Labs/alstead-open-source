// The bridge relays opaque JSON-RPC lines verbatim; schema-decoding foreign
// payloads here would reject traffic it must pass through untouched.
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeReadline from "node:readline";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { discardResponseBody, responsePayloads } from "@alstead/shared/mcpResponsePayloads";

/**
 * Stdio-to-HTTP bridge for Haven's MCP endpoint.
 *
 * ACP agents must support stdio MCP servers, while optional http/sse support
 * is unevenly implemented. `haven acp-mcp-bridge` runs as the stdio MCP server an
 * ACP agent spawns and forwards each JSON-RPC line to Haven's authenticated
 * streamable-HTTP endpoint: single JSON responses and SSE streams are written
 * back as newline-delimited JSON-RPC, notification acknowledgements (202/204)
 * produce no output, and the `mcp-session-id` / negotiated protocol version
 * are replayed on subsequent requests.
 *
 * This entry sits on the ACP first-message critical path (bin.ts fast-paths
 * it before the CLI graph), so it imports only effect core modules; keep the
 * import list lean when changing it.
 */

export class AcpMcpBridgeError extends Error {
  readonly _tag = "AcpMcpBridgeError";
}

const bridgeError = (cause: unknown): AcpMcpBridgeError =>
  cause instanceof AcpMcpBridgeError
    ? cause
    : new AcpMcpBridgeError(cause instanceof Error ? cause.message : String(cause), { cause });

interface JsonRpcEnvelope {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: unknown;
}

const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface AcpMcpStdioBridgeOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): unknown };
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

function asEnvelope(value: unknown): JsonRpcEnvelope | null {
  return typeof value === "object" && value !== null ? (value as JsonRpcEnvelope) : null;
}

function protocolVersionOf(entry: unknown): string | null {
  const result = asEnvelope(entry)?.result;
  const version =
    typeof result === "object" && result !== null
      ? (result as { readonly protocolVersion?: unknown }).protocolVersion
      : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

export interface AcpMcpToolCallOptions {
  readonly endpoint: string;
  readonly authorization: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly fetchImplementation?: (url: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Call one MCP tool through a fresh authenticated HTTP session.
 *
 * This is the terminal fallback for ACP agents that accept `mcpServers` in
 * `session/new` but fail to expose those tools to their model. Compliant ACP
 * agents continue to use the stdio bridge above.
 */
export function callAcpMcpTool(
  options: AcpMcpToolCallOptions,
): Effect.Effect<unknown, AcpMcpBridgeError> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  return Effect.gen(function* () {
    // The bridge is single-fibered at creation time; concurrent sends only
    // read these after the sequential handshake, so plain locals suffice.
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;

    const send = (message: unknown): Effect.Effect<ReadonlyArray<unknown>, AcpMcpBridgeError> =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              redirect: "error",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: options.authorization,
                connection: "close",
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
                ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
              },
              body: JSON.stringify(message),
            }),
          catch: bridgeError,
        });
        sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        if (!response.ok) {
          yield* discardResponseBody(response);
          return yield* Effect.fail(
            new AcpMcpBridgeError(`Workshop MCP endpoint responded with HTTP ${response.status}.`),
          );
        }
        const payloads = yield* Stream.runCollect(responsePayloads(response, bridgeError));
        for (const payload of payloads) {
          protocolVersion = protocolVersionOf(payload) ?? protocolVersion;
        }
        return payloads;
      });

    const initializeId = "t3-acp-cli-initialize";
    const initialized = yield* send({
      jsonrpc: "2.0",
      id: initializeId,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "alstead-acp-cli", version: "0.0.0" },
      },
    });
    const initializeResponse = initialized.find((entry) => asEnvelope(entry)?.id === initializeId);
    if (initializeResponse === undefined || asEnvelope(initializeResponse)?.error !== undefined) {
      return yield* Effect.fail(
        new AcpMcpBridgeError("Workshop MCP endpoint rejected initialization."),
      );
    }
    yield* send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const callId = "t3-acp-cli-tool-call";
    const responses = yield* send({
      jsonrpc: "2.0",
      id: callId,
      method: "tools/call",
      params: { name: options.tool, arguments: options.arguments },
    });
    const response = responses.find((entry) => asEnvelope(entry)?.id === callId);
    const envelope = asEnvelope(response);
    if (envelope === null || envelope.error !== undefined) {
      return yield* Effect.fail(
        new AcpMcpBridgeError(
          `Workshop MCP tool call failed${envelope?.error === undefined ? "." : `: ${JSON.stringify(envelope.error)}`}`,
        ),
      );
    }
    return envelope.result;
  });
}

export function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Effect.Effect<void> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  return Effect.gen(function* () {
    // Dispatch happens synchronously on the single stream fiber, so plain
    // locals carry the shared session state; forwards mutate them in
    // completion order exactly like the wire does.
    let sessionId: string | null = null;
    let protocolVersion: string | null = null;
    const running = new Set<Fiber.Fiber<void>>();

    const writeMessage = (message: unknown): Effect.Effect<void> =>
      Effect.sync(() => {
        options.output.write(`${JSON.stringify(message)}\n`);
      });

    const handleServerPayload = (payload: unknown): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const entry of Array.isArray(payload) ? payload : [payload]) {
          protocolVersion = protocolVersionOf(entry) ?? protocolVersion;
          yield* writeMessage(entry);
        }
      });

    const respondWithError = (
      requestId: unknown,
      message: string,
      code = -32603,
    ): Effect.Effect<void> =>
      writeMessage({
        jsonrpc: "2.0",
        id: requestId ?? null,
        error: { code, message },
      });

    const forward = (line: string, envelope: JsonRpcEnvelope): Effect.Effect<void> =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            fetchImplementation(options.endpoint, {
              method: "POST",
              redirect: "error",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: options.authorization,
                connection: "close",
                ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
                ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }),
              },
              body: line,
            }),
          catch: bridgeError,
        });
        sessionId = response.headers.get("mcp-session-id") ?? sessionId;
        if (!response.ok) {
          if (envelope.id !== undefined) {
            yield* respondWithError(
              envelope.id,
              `Workshop MCP endpoint responded with HTTP ${response.status}.`,
            );
          }
          return yield* discardResponseBody(response);
        }
        yield* Stream.runForEach(responsePayloads(response, bridgeError), handleServerPayload);
      }).pipe(
        Effect.catchCause((cause) => {
          if (envelope.id === undefined) return Effect.void;
          const error = Cause.squash(cause);
          return respondWithError(
            envelope.id,
            `Workshop MCP bridge request failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      );

    // Only session establishment is ordered; client responses to
    // server-initiated SSE requests must bypass the barrier or they would
    // deadlock the still-open HTTP exchange, and normal MCP calls stay
    // concurrent after initialization.
    let sessionBarrier: Effect.Effect<void> = Effect.void;
    let sessionBarrierPending = false;

    const launch = (task: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(task);
        running.add(fiber);
        yield* Effect.forkChild(
          Fiber.await(fiber).pipe(
            Effect.andThen(
              Effect.sync(() => {
                running.delete(fiber);
              }),
            ),
          ),
        );
      });

    const dispatch = (line: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (line.trim().length === 0) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return yield* respondWithError(null, "Parse error", -32700);
        }
        const envelope = asEnvelope(parsed);
        if (envelope === null) return;
        const isResponse =
          envelope.id !== undefined && ("result" in envelope || "error" in envelope);
        const isSessionHandshake =
          envelope.method === "initialize" || envelope.method === "notifications/initialized";
        if (isResponse) {
          return yield* launch(forward(line, envelope));
        }
        if (isSessionHandshake) {
          const prior = sessionBarrier;
          const fiber = yield* Effect.forkChild(
            prior.pipe(Effect.andThen(forward(line, envelope))),
          );
          running.add(fiber);
          const barrier = Fiber.await(fiber).pipe(Effect.asVoid);
          sessionBarrier = barrier;
          sessionBarrierPending = true;
          yield* Effect.forkChild(
            Fiber.await(fiber).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  running.delete(fiber);
                  if (sessionBarrier === barrier) sessionBarrierPending = false;
                }),
              ),
            ),
          );
          return;
        }
        const task = sessionBarrierPending
          ? sessionBarrier.pipe(Effect.andThen(forward(line, envelope)))
          : forward(line, envelope);
        return yield* launch(task);
      });

    const reader = NodeReadline.createInterface({ input: options.input });
    yield* Stream.runForEach(Stream.fromAsyncIterable(reader, bridgeError), dispatch).pipe(
      Effect.catchCause(() => Effect.void),
    );
    yield* Fiber.awaitAll(running);
  });
}

/**
 * Argv runner for `haven acp-mcp-bridge` and `haven acp-mcp-call`, shared by the
 * fast-path dispatch in bin.ts and the full CLI's command handlers. Kept free
 * of heavy imports: these commands run on the ACP first-message critical path.
 */
export async function runAcpMcpCliFastPath(
  command: "acp-mcp-bridge" | "acp-mcp-call",
  args: ReadonlyArray<string>,
): Promise<void> {
  const endpoint = process.env.ALSTEAD_ACP_MCP_ENDPOINT;
  const authorization = process.env.ALSTEAD_ACP_MCP_AUTHORIZATION;
  if (endpoint === undefined || authorization === undefined) {
    process.stderr.write(
      `${command} requires ALSTEAD_ACP_MCP_ENDPOINT and ALSTEAD_ACP_MCP_AUTHORIZATION.\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (command === "acp-mcp-bridge") {
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        endpoint,
        authorization,
        input: process.stdin,
        output: process.stdout,
      }),
    );
    return;
  }
  const [tool, argumentsJson] = args;
  if (tool === undefined || argumentsJson === undefined) {
    process.stderr.write("acp-mcp-call requires <tool> and <arguments-json>.\n");
    process.exitCode = 2;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    process.stderr.write("acp-mcp-call arguments must be valid JSON.\n");
    process.exitCode = 2;
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    process.stderr.write("acp-mcp-call arguments must be a JSON object.\n");
    process.exitCode = 2;
    return;
  }
  const result = await Effect.runPromise(
    callAcpMcpTool({
      endpoint,
      authorization,
      tool,
      arguments: parsed as Record<string, unknown>,
    }),
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

const DEFAULT_PUBLIC_URL_ENV_VARS = ["ALSTEAD_WORKSHOP_MCP_URL", "WORKSHOP_MCP_URL"] as const;
const DEFAULT_PUBLIC_TOKEN_ENV_VARS = ["ALSTEAD_WORKSHOP_MCP_TOKEN", "WORKSHOP_MCP_TOKEN"] as const;
const VALID_ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1") {
    return true;
  }
  const octets = normalized.split(".");
  if (octets.length === 4 && octets[0] === "127") {
    return octets.every(
      (octet) => /^\d+$/.test(octet) && Number(octet) >= 0 && Number(octet) <= 255,
    );
  }
  return false;
}

export function normalizeBearerAuthorization(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (/^bearer(?:\s+|$)/i.test(trimmed)) {
    const token = trimmed.replace(/^bearer\s*/i, "").trim();
    return token.length > 0 ? `Bearer ${token}` : "";
  }
  return `Bearer ${trimmed}`;
}

export type ParsedPublicMcpCliArgs =
  | {
      readonly ok: true;
      readonly help: boolean;
      readonly url?: string;
      readonly tokenEnv?: string;
      readonly positionals: ReadonlyArray<string>;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function parsePublicMcpCliArgs(args: ReadonlyArray<string>): ParsedPublicMcpCliArgs {
  let url: string | undefined;
  let tokenEnv: string | undefined;
  let help = false;
  const positionals: Array<string> = [];
  let stopFlags = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!stopFlags && arg === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (arg === "--help" || arg === "-h")) {
      help = true;
      continue;
    }
    if (!stopFlags && (arg === "--url" || arg.startsWith("--url="))) {
      const value = arg === "--url" ? args[++index] : arg.slice("--url=".length);
      if (value === undefined || value.trim().length === 0) {
        return { ok: false, error: "--url requires a Workshop /mcp URL." };
      }
      url = value.trim();
      continue;
    }
    if (!stopFlags && (arg === "--token-env" || arg.startsWith("--token-env="))) {
      const value = arg === "--token-env" ? args[++index] : arg.slice("--token-env=".length);
      const trimmed = value?.trim() ?? "";
      if (trimmed.length === 0) {
        return { ok: false, error: "--token-env requires an environment variable name." };
      }
      if (!VALID_ENV_VAR_NAME_PATTERN.test(trimmed)) {
        return {
          ok: false,
          error:
            "--token-env must be a valid environment variable name (letters, digits, underscores).",
        };
      }
      tokenEnv = trimmed;
      continue;
    }
    if (!stopFlags && arg.startsWith("-")) {
      const flagName = arg.split("=", 1)[0] ?? arg;
      return { ok: false, error: `Unknown option: ${flagName}` };
    }
    positionals.push(arg);
  }

  return {
    ok: true,
    help,
    ...(url !== undefined ? { url } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    positionals,
  };
}

export type ResolvedPublicMcpConfig =
  | {
      readonly ok: true;
      readonly endpoint: string;
      readonly authorization: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function resolvePublicMcpConfig(input: {
  readonly url?: string;
  readonly tokenEnv?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): ResolvedPublicMcpConfig {
  const rawUrl =
    input.url ??
    DEFAULT_PUBLIC_URL_ENV_VARS.map((name) => input.env[name]?.trim()).find(
      (value): value is string => Boolean(value),
    );
  if (!rawUrl) {
    return {
      ok: false,
      error: `Missing Workshop MCP URL. Pass --url <https://.../mcp> or set ${DEFAULT_PUBLIC_URL_ENV_VARS.join(" or ")}.`,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      error: "Invalid Workshop MCP URL. Expected an https:// URL (or http:// for loopback hosts).",
    };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return {
      ok: false,
      error: "Workshop MCP URL must use https:// (or http:// for loopback hosts only).",
    };
  }
  if (parsedUrl.protocol === "http:" && !isLoopbackHostname(parsedUrl.hostname)) {
    return {
      ok: false,
      error:
        "Refusing unencrypted http:// URL for a non-loopback host; use https:// (plain http:// is allowed only for loopback hosts).",
    };
  }

  let rawToken: string | undefined;
  if (input.tokenEnv !== undefined) {
    rawToken = input.env[input.tokenEnv];
    if (!rawToken || rawToken.trim().length === 0) {
      return {
        ok: false,
        error: `Environment variable ${input.tokenEnv} is not set or empty.`,
      };
    }
  } else {
    rawToken = DEFAULT_PUBLIC_TOKEN_ENV_VARS.map((name) => input.env[name]).find(
      (value): value is string => Boolean(value && value.trim().length > 0),
    );
    if (!rawToken) {
      return {
        ok: false,
        error: `Missing Workshop MCP token. Set ${DEFAULT_PUBLIC_TOKEN_ENV_VARS.join(" or ")} (or pass --token-env <VAR>).`,
      };
    }
  }

  const authorization = normalizeBearerAuthorization(rawToken);
  if (authorization.length === 0) {
    return { ok: false, error: "Workshop MCP token is empty." };
  }

  return {
    ok: true,
    endpoint: parsedUrl.toString(),
    authorization,
  };
}

function publicMcpUsage(command: "mcp-bridge" | "mcp-call"): string {
  if (command === "mcp-bridge") {
    return [
      "Usage: alstead mcp-bridge [--url <https://.../mcp>] [--token-env <VAR>]",
      "",
      "Runs a stdio MCP server forwarding to a Workshop /mcp endpoint.",
      "Defaults: ALSTEAD_WORKSHOP_MCP_URL / WORKSHOP_MCP_URL and ALSTEAD_WORKSHOP_MCP_TOKEN / WORKSHOP_MCP_TOKEN.",
      "",
    ].join("\n");
  }
  return [
    "Usage: alstead mcp-call [--url <https://.../mcp>] [--token-env <VAR>] <tool> [arguments-json]",
    "",
    "Calls one Workshop MCP tool and prints JSON to stdout.",
    "Defaults: ALSTEAD_WORKSHOP_MCP_URL / WORKSHOP_MCP_URL and ALSTEAD_WORKSHOP_MCP_TOKEN / WORKSHOP_MCP_TOKEN.",
    "",
  ].join("\n");
}

/**
 * Argv runner for `alstead mcp-bridge` and `alstead mcp-call`. Reads the scoped
 * bearer token from an environment variable so credentials never appear on argv.
 */
export async function runPublicMcpCliFastPath(
  command: "mcp-bridge" | "mcp-call",
  args: ReadonlyArray<string>,
  deps?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly input?: NodeJS.ReadableStream;
    readonly output?: { readonly write: (chunk: string) => unknown };
    readonly stderr?: { readonly write: (chunk: string) => unknown };
    readonly fetchImplementation?: typeof fetch;
  },
): Promise<number> {
  const env = deps?.env ?? process.env;
  const output = deps?.output ?? process.stdout;
  const stderr = deps?.stderr ?? process.stderr;
  const input = deps?.input ?? process.stdin;

  const parsed = parsePublicMcpCliArgs(args);
  if (!parsed.ok) {
    stderr.write(`${command}: ${parsed.error}\n`);
    if (deps === undefined) process.exitCode = 2;
    return 2;
  }
  if (parsed.help) {
    output.write(publicMcpUsage(command));
    return 0;
  }

  const config = resolvePublicMcpConfig({
    ...(parsed.url !== undefined ? { url: parsed.url } : {}),
    ...(parsed.tokenEnv !== undefined ? { tokenEnv: parsed.tokenEnv } : {}),
    env,
  });
  if (!config.ok) {
    stderr.write(`${command}: ${config.error}\n`);
    if (deps === undefined) process.exitCode = 2;
    return 2;
  }

  if (command === "mcp-bridge") {
    if (parsed.positionals.length > 0) {
      stderr.write(`mcp-bridge does not take positional arguments.\n`);
      if (deps === undefined) process.exitCode = 2;
      return 2;
    }
    await Effect.runPromise(
      runAcpMcpStdioBridge({
        endpoint: config.endpoint,
        authorization: config.authorization,
        input,
        output,
        ...(deps?.fetchImplementation ? { fetchImplementation: deps.fetchImplementation } : {}),
      }),
    );
    return 0;
  }

  const [tool, argumentsJson = "{}"] = parsed.positionals;
  if (!tool) {
    stderr.write("mcp-call requires <tool> and optional [arguments-json].\n");
    if (deps === undefined) process.exitCode = 2;
    return 2;
  }
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(argumentsJson);
  } catch {
    stderr.write("mcp-call arguments must be valid JSON.\n");
    if (deps === undefined) process.exitCode = 2;
    return 2;
  }
  if (typeof parsedArgs !== "object" || parsedArgs === null || Array.isArray(parsedArgs)) {
    stderr.write("mcp-call arguments must be a JSON object.\n");
    if (deps === undefined) process.exitCode = 2;
    return 2;
  }

  try {
    const result = await Effect.runPromise(
      callAcpMcpTool({
        endpoint: config.endpoint,
        authorization: config.authorization,
        tool,
        arguments: parsedArgs as Record<string, unknown>,
        ...(deps?.fetchImplementation ? { fetchImplementation: deps.fetchImplementation } : {}),
      }),
    );
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${command}: ${message}\n`);
    if (deps === undefined) process.exitCode = 1;
    return 1;
  }
}
