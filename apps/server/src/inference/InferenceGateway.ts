/**
 * InferenceGateway — `/inference/<server>/v1/*`, the one place a linked provider instance reaches
 * a registered model server.
 *
 * It forwards `models`, `chat/completions`, `completions`, `responses` and `messages` to the
 * server a gateway credential was issued for, with that server's stored key and nothing else from
 * the caller: the harness only ever holds the gateway token. Redirects are refused, not followed,
 * so the key never reaches another origin, and the route is untraced so neither the token nor the
 * prompt becomes a span attribute. Generation requests wait in the server's admission queue (chat
 * ahead of scheduled work ahead of background writing). Streams pass through unbuffered while a
 * meter reads usage, and each request is recorded once in the request log: tokens, queue wait,
 * time to first token and decode time, never prompt or response text.
 *
 * A request's admission slot and upstream fetch live in one lease scope. The first terminal
 * writer (completion, failure, refusal, the client leaving, or the credential being revoked
 * because its session stopped or the server is shutting down) records the request and closes the
 * lease, which frees the slot and aborts the upstream fetch.
 *
 * @module inference/InferenceGateway
 */
import {
  type InferenceApiProtocol,
  type InferenceRequestPurpose,
  InferenceServerId,
  type RouteTaskInput,
  type RoutingReceipt,
  type RunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
  HttpRouter,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as InferenceRouting from "./InferenceRouting.ts";
import * as InferenceStops from "./InferenceStops.ts";
import {
  DEFAULT_RUN_MAX_DURATION_MS,
  FIRST_CONTENT_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  makeInferenceWatchdog,
  type WatchdogReason,
} from "./InferenceWatchdog.ts";
import {
  checkEndpointHealth,
  InferenceServerRegistry,
  parseBaseUrl,
  PREFLIGHT_HEALTH_TIMEOUT,
} from "./InferenceServerRegistry.ts";
import {
  getRecentDecodeTokensPerSecond,
  makeUsageMeter,
  recordRecentDecodeSpeed,
} from "./inferenceUsage.ts";
import * as LocalComputeTelemetry from "./LocalComputeTelemetry.ts";
import { flattenNamespaceTools, makeResponseRestorer } from "./responsesNamespaceTools.ts";
import * as TaskModelRouter from "./TaskModelRouter.ts";

/** Sentinel model IDs that explicitly request Auto-JEV live task-aware model routing. */
export const AUTO_JEV_MODEL_IDS: ReadonlySet<string> = new Set([
  "auto-jev",
  "alstead-auto",
  "jev-auto",
]);

export const isAutoJevModelId = (model: string): boolean =>
  AUTO_JEV_MODEL_IDS.has(model.trim().toLowerCase());

export interface SharedTaskRoutingRuntime {
  readonly router: TaskModelRouter.TaskModelRouter["Service"];
  readonly telemetry?: LocalComputeTelemetry.LocalComputeTelemetry["Service"];
}

let sharedTaskRoutingRuntime: SharedTaskRoutingRuntime | undefined;

/**
 * Registers the server-lifetime `TaskModelRouter` / `LocalComputeTelemetry` instance so HTTP
 * inference gateway turns and WebSocket `LocalComputeBar` clients share live policy and receipts
 * when `TaskModelRouter` is not explicitly provided in the gateway's Effect layer.
 */
export function registerSharedTaskRoutingRuntime(
  runtime: SharedTaskRoutingRuntime | undefined,
): () => void {
  sharedTaskRoutingRuntime = runtime;
  return () => {
    if (sharedTaskRoutingRuntime === runtime) {
      sharedTaskRoutingRuntime = undefined;
    }
  };
}

/** Returns the server-lifetime `TaskModelRouter` / `LocalComputeTelemetry` runtime when registered. */
export function getSharedTaskRoutingRuntime(): SharedTaskRoutingRuntime | undefined {
  return sharedTaskRoutingRuntime;
}

const INFERENCE_ROUTE_PREFIX = "/inference";

const GENERATION_PATHS: Readonly<Record<string, InferenceApiProtocol>> = {
  "chat/completions": "chat-completions",
  completions: "completions",
  responses: "responses",
  messages: "messages",
};

/** Prompts with inline images can be large; anything past this is refused before buffering more. */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

// Only what the protocols need crosses; cookies, client credentials and proxy headers never do.
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
];
const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
  // Prevent untrusted upstreams from spoofing Alstead's live routing transparency headers.
  "x-alstead-routing-receipt-id",
  "x-alstead-routing-lane",
  "x-alstead-routing-model",
  "x-alstead-routing-scorer",
  "x-alstead-stakes-triggered",
]);

/**
 * OpenCode 2 sends its session id on every model request. Read only on an instance credential,
 * within that instance; the allowlist above already keeps it from the upstream.
 */
const HARNESS_SESSION_HEADER = "x-opencode-session-id";

const errorResponse = (status: number, type: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: { type, message } },
    { status, headers: { "cache-control": "no-store" } },
  );

const presentedToken = (request: HttpServerRequest.HttpServerRequest): string => {
  const authorization = request.headers.authorization;
  if (authorization !== undefined && /^bearer\s+/i.test(authorization)) {
    return authorization.replace(/^bearer\s+/i, "").trim();
  }
  return request.headers["x-api-key"]?.trim() ?? "";
};

const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Stream.runFoldEffect(
    request.stream,
    () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
    (state, chunk) =>
      state.size + chunk.length > MAX_REQUEST_BYTES
        ? Effect.fail("too_large" as const)
        : Effect.succeed({ chunks: [...state.chunks, chunk], size: state.size + chunk.length }),
  ).pipe(Effect.map(({ chunks }) => Buffer.concat(chunks)));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Sorted keys, so equal content always serializes to equal bytes. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .toSorted()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

/** The part of a request a server can cache across turns: system text and tools. */
function staticPrefixOf(protocol: InferenceApiProtocol, body: Record<string, unknown>) {
  switch (protocol) {
    case "chat-completions": {
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const end = messages.findIndex(
        (message) =>
          !isRecord(message) || (message.role !== "system" && message.role !== "developer"),
      );
      return { system: end === -1 ? messages : messages.slice(0, end), tools: body.tools ?? null };
    }
    case "responses":
      return { instructions: body.instructions ?? null, tools: body.tools ?? null };
    case "messages":
      return { system: body.system ?? null, tools: body.tools ?? null };
    case "completions":
      return undefined;
  }
}

/** The canonical static prefix the gateway hashes for prompt cache health, for one request body. */
export const inferenceStaticPrefix = (
  protocol: InferenceApiProtocol,
  body: Record<string, unknown>,
) => {
  const prefix = staticPrefixOf(protocol, body);
  return prefix === undefined ? undefined : canonicalJson(prefix);
};

const tokenCount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const IMAGE_PART_TYPES = new Set(["image_url", "input_image", "image"]);

function extractContentSummary(content: unknown): {
  readonly text: string;
  readonly hasImage: boolean;
} {
  if (typeof content === "string") {
    return { text: content.trim(), hasImage: false };
  }
  if (!Array.isArray(content)) {
    return { text: "", hasImage: false };
  }
  const textParts: Array<string> = [];
  let hasImage = false;
  for (const part of content) {
    if (typeof part === "string") {
      const trimmed = part.trim();
      if (trimmed !== "") textParts.push(trimmed);
      continue;
    }
    if (!isRecord(part)) continue;
    const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
    if (
      IMAGE_PART_TYPES.has(type) ||
      (part.image_url !== undefined && part.image_url !== null) ||
      (part.input_image !== undefined && part.input_image !== null)
    ) {
      hasImage = true;
    }
    if (typeof part.text === "string") {
      const trimmed = part.text.trim();
      if (trimmed !== "") textParts.push(trimmed);
    }
  }
  return { text: textParts.join("\n").trim(), hasImage };
}

/**
 * Extracts the latest user prompt, up to 4 recent prior user turns, and image attachment presence
 * from an OpenAI Chat Completions, Responses, Anthropic Messages, or Completions JSON body.
 */
export function extractTaskRoutingInput(
  protocol: InferenceApiProtocol,
  body: Record<string, unknown>,
): RouteTaskInput {
  switch (protocol) {
    case "chat-completions":
    case "messages": {
      const rawMessages = Array.isArray(body.messages) ? body.messages : [];
      const userTurns: Array<{ readonly text: string; readonly hasImage: boolean }> = [];
      for (const message of rawMessages) {
        if (!isRecord(message) || message.role !== "user") continue;
        userTurns.push(extractContentSummary(message.content));
      }
      if (userTurns.length === 0) {
        return { prompt: "", history: [], hasImageAttachments: false };
      }
      const latest = userTurns[userTurns.length - 1]!;
      const history = userTurns
        .slice(0, -1)
        .slice(-4)
        .filter((turn) => turn.text !== "")
        .map((turn) => ({ role: "user" as const, content: turn.text }));
      return {
        prompt: latest.text,
        history,
        hasImageAttachments: latest.hasImage,
      };
    }
    case "responses": {
      const input = body.input;
      if (typeof input === "string") {
        return { prompt: input.trim(), history: [], hasImageAttachments: false };
      }
      if (!Array.isArray(input)) {
        return { prompt: "", history: [], hasImageAttachments: false };
      }
      const userTurns: Array<{ readonly text: string; readonly hasImage: boolean }> = [];
      let trailingTexts: Array<string> = [];
      let trailingImage = false;
      for (const item of input) {
        if (typeof item === "string") {
          const trimmed = item.trim();
          if (trimmed !== "") trailingTexts.push(trimmed);
          continue;
        }
        if (!isRecord(item)) continue;
        if (item.role === "assistant") {
          if (trailingTexts.length > 0 || trailingImage) {
            userTurns.push({
              text: trailingTexts.join("\n").trim(),
              hasImage: trailingImage,
            });
            trailingTexts = [];
            trailingImage = false;
          }
          continue;
        }
        if (item.role === "user") {
          const summary = extractContentSummary(item.content);
          userTurns.push({
            text: [...trailingTexts, ...(summary.text !== "" ? [summary.text] : [])]
              .join("\n")
              .trim(),
            hasImage: trailingImage || summary.hasImage,
          });
          trailingTexts = [];
          trailingImage = false;
          continue;
        }
        const type = typeof item.type === "string" ? item.type.toLowerCase() : "";
        if (
          IMAGE_PART_TYPES.has(type) ||
          (item.image_url !== undefined && item.image_url !== null) ||
          (item.input_image !== undefined && item.input_image !== null)
        ) {
          trailingImage = true;
        }
        if (typeof item.text === "string") {
          const trimmed = item.text.trim();
          if (trimmed !== "") trailingTexts.push(trimmed);
        }
      }
      if (trailingTexts.length > 0 || trailingImage) {
        if (userTurns.length > 0 && trailingTexts.length === 0) {
          const prev = userTurns[userTurns.length - 1]!;
          userTurns[userTurns.length - 1] = {
            text: prev.text,
            hasImage: prev.hasImage || trailingImage,
          };
        } else {
          userTurns.push({
            text: trailingTexts.join("\n").trim(),
            hasImage: trailingImage,
          });
        }
      }
      if (userTurns.length === 0) {
        return { prompt: "", history: [], hasImageAttachments: false };
      }
      const latest = userTurns[userTurns.length - 1]!;
      const history = userTurns
        .slice(0, -1)
        .slice(-4)
        .filter((turn) => turn.text !== "")
        .map((turn) => ({ role: "user" as const, content: turn.text }));
      return {
        prompt: latest.text,
        history,
        hasImageAttachments: latest.hasImage,
      };
    }
    case "completions": {
      const prompt =
        typeof body.prompt === "string"
          ? body.prompt.trim()
          : Array.isArray(body.prompt)
            ? body.prompt
                .filter((item): item is string => typeof item === "string")
                .join("\n")
                .trim()
            : "";
      return { prompt, history: [], hasImageAttachments: false };
    }
  }
}

/**
 * Codex CLI sends multiple `role: "developer"` items in Responses `input` (and may also set
 * `instructions`). Local servers like Ollama map `developer` → `system`, which causes Qwen/Llama
 * Jinja templates to fail with HTTP 500 ("System message must be at the beginning") when more than
 * one system/developer message is present. Coalesce multiple/late text-only `developer`/`system`
 * items into top-level `instructions` so local Responses API turns succeed cleanly.
 */
function extractSystemMessageText(item: Record<string, unknown>): string | undefined {
  if (typeof item.content === "string") {
    return item.content;
  }
  if (!Array.isArray(item.content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part) || typeof part.text !== "string") {
      return undefined;
    }
    if (part.text.length > 0) {
      parts.push(part.text);
    }
  }
  return parts.join("\n\n");
}

function coalesceResponsesDeveloperMessages(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!Array.isArray(body.input)) return undefined;
  const hasExistingInstructions =
    typeof body.instructions === "string" && body.instructions.trim().length > 0;

  let systemCount = 0;
  let hasLateSystem = false;
  let seenNonSystem = false;
  for (const item of body.input) {
    const isSystemLike =
      isRecord(item) &&
      (item.type === undefined || item.type === "message") &&
      (item.role === "developer" || item.role === "system");
    if (isSystemLike) {
      systemCount += 1;
      if (seenNonSystem) hasLateSystem = true;
    } else {
      seenNonSystem = true;
    }
  }

  if (systemCount === 0 || (systemCount === 1 && !hasExistingInstructions && !hasLateSystem)) {
    return undefined;
  }

  const instructionParts: string[] = hasExistingInstructions ? [String(body.instructions)] : [];
  const nextInput: unknown[] = [];
  let changed = false;

  for (const item of body.input) {
    const isSystemLike =
      isRecord(item) &&
      (item.type === undefined || item.type === "message") &&
      (item.role === "developer" || item.role === "system");
    if (isSystemLike) {
      const text = extractSystemMessageText(item);
      if (text !== undefined) {
        if (text.trim().length > 0) {
          instructionParts.push(text);
        }
        changed = true;
        continue;
      }
    }
    nextInput.push(item);
  }

  if (!changed) return undefined;
  return {
    ...body,
    instructions: instructionParts.join("\n\n"),
    input: nextInput,
  };
}

const CORE_LOCAL_RESPONSES_TOOL_PATTERN =
  /^(shell|exec|exec_command|write_stdin|apply_patch|update_plan|read_file|write_file|edit_file|list_dir|grep|glob|find|bash)$/i;

const RESPONSES_TRUNCATION_SUFFIX = "\n\n[Truncated to fit local model context window]";

/**
 * Ensures an OpenAI Responses API payload fits inside a local server's `servedContextWindow`
 * (e.g. Ollama's 32,768 window). Returns `undefined` when the payload already fits within the
 * 75% input budget so normal requests pass through untouched.
 *
 * When Codex CLI or another client attaches huge host MCP tool schemas or oversized instructions
 * (e.g. >300k tokens on a trivial prompt), trims in priority order:
 * 1. Prune bloated non-core tools (preserving core coding tools within budget)
 * 2. Cap oversized `instructions`
 * 3. Trim oldest `input` history items while preserving the latest prompt
 */
export function fitResponsesBodyToContextWindow(
  body: Record<string, unknown>,
  contextWindow: number,
): Record<string, unknown> | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  const inputBudgetTokens = Math.max(2_048, Math.floor(contextWindow * 0.75));
  const inputBudgetChars = inputBudgetTokens * 4;
  if (JSON.stringify(body).length <= inputBudgetChars) return undefined;

  let next: Record<string, unknown> = { ...body };

  // 1. Prune oversized `tools` array (most common cause of >100k-token local Codex overflow).
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const toolsBudgetChars = Math.floor(inputBudgetChars * 0.3);
    const toolsJsonLen = JSON.stringify(next.tools).length;
    if (toolsJsonLen > toolsBudgetChars) {
      const toolNameOf = (tool: unknown): string =>
        isRecord(tool) && typeof tool.name === "string" ? tool.name : "";
      const coreTools = next.tools.filter((tool) =>
        CORE_LOCAL_RESPONSES_TOOL_PATTERN.test(toolNameOf(tool)),
      );
      const compactTool = (tool: unknown): unknown => {
        if (!isRecord(tool)) return tool;
        const description =
          typeof tool.description === "string" && tool.description.length > 200
            ? `${tool.description.slice(0, 197)}...`
            : tool.description;
        return description === tool.description ? tool : { ...tool, description };
      };
      const keptTools: unknown[] = [];
      let keptChars = 2; // "[]"
      for (const tool of coreTools) {
        const candidate = compactTool(tool);
        const size = JSON.stringify(candidate).length + 1;
        if (keptChars + size <= toolsBudgetChars) {
          keptTools.push(candidate);
          keptChars += size;
        }
      }
      next = { ...next, tools: keptTools };
    }
  }

  // 2. Cap oversized `instructions` if the body is still over budget.
  if (
    JSON.stringify(next).length > inputBudgetChars &&
    typeof next.instructions === "string" &&
    next.instructions.length > Math.floor(inputBudgetChars * 0.25)
  ) {
    const instructionsBudgetChars = Math.max(1_024, Math.floor(inputBudgetChars * 0.25));
    const keep = Math.max(256, instructionsBudgetChars - RESPONSES_TRUNCATION_SUFFIX.length);
    next = {
      ...next,
      instructions: `${next.instructions.slice(0, keep)}${RESPONSES_TRUNCATION_SUFFIX}`,
    };
  }

  // 3. If still over budget and `input` has multiple items, keep the latest item + newest fitting history.
  if (
    JSON.stringify(next).length > inputBudgetChars &&
    Array.isArray(next.input) &&
    next.input.length > 1
  ) {
    const baseWithoutInput = JSON.stringify({ ...next, input: [] }).length;
    const remainingChars = Math.max(2_048, inputBudgetChars - baseWithoutInput);
    const kept: unknown[] = [];
    let usedChars = 0;
    for (let index = next.input.length - 1; index >= 0; index -= 1) {
      const item = next.input[index]!;
      const itemLen = JSON.stringify(item).length + 1;
      if (kept.length === 0 || usedChars + itemLen <= remainingChars) {
        kept.unshift(item);
        usedChars += itemLen;
      } else {
        break;
      }
    }
    next = { ...next, input: kept };
  }

  return next;
}

/**
 * Fits an OpenAI `/v1/chat/completions` request body inside a local model's context window.
 *
 * Clients such as OpenCode can send >60k tokens of system prompts, tool schemas, and prior turns
 * to a 32k-context local Ollama model. Trims in priority order only when the body exceeds the
 * conservative input budget:
 * 1. Prune bloated non-core `tools` (preserving core coding tools within budget)
 * 2. Cap oversized `system`/`developer` message content
 * 3. Trim oldest non-system `messages` (preserving system messages + the latest message, truncating
 *    oversized individual message strings if needed)
 */
export function fitChatCompletionsBodyToContextWindow(
  body: Record<string, unknown>,
  contextWindow: number,
): Record<string, unknown> | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  // Code/JSON tool schemas tokenize densely (~3 chars/token); target 65% of context for input.
  const inputBudgetTokens = Math.max(2_048, Math.floor(contextWindow * 0.65));
  const inputBudgetChars = inputBudgetTokens * 3;
  if (JSON.stringify(body).length <= inputBudgetChars) return undefined;

  let next: Record<string, unknown> = { ...body };

  // 1. Prune oversized `tools` array (OpenAI chat-completions uses `{ type: "function", function: { name, description, parameters } }`).
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const toolsBudgetChars = Math.floor(inputBudgetChars * 0.25);
    const toolsJsonLen = JSON.stringify(next.tools).length;
    if (toolsJsonLen > toolsBudgetChars) {
      const toolNameOf = (tool: unknown): string => {
        if (!isRecord(tool)) return "";
        if (typeof tool.name === "string") return tool.name;
        if (isRecord(tool.function) && typeof tool.function.name === "string") {
          return tool.function.name;
        }
        return "";
      };
      const coreTools = next.tools.filter((tool) =>
        CORE_LOCAL_RESPONSES_TOOL_PATTERN.test(toolNameOf(tool)),
      );
      const compactTool = (tool: unknown): unknown => {
        if (!isRecord(tool)) return tool;
        if (isRecord(tool.function) && typeof tool.function.description === "string") {
          const desc =
            tool.function.description.length > 200
              ? `${tool.function.description.slice(0, 197)}...`
              : tool.function.description;
          return desc === tool.function.description
            ? tool
            : { ...tool, function: { ...tool.function, description: desc } };
        }
        if (typeof tool.description === "string" && tool.description.length > 200) {
          return { ...tool, description: `${tool.description.slice(0, 197)}...` };
        }
        return tool;
      };
      const keptTools: unknown[] = [];
      let keptChars = 2; // "[]"
      for (const tool of coreTools) {
        const candidate = compactTool(tool);
        const size = JSON.stringify(candidate).length + 1;
        if (keptChars + size <= toolsBudgetChars) {
          keptTools.push(candidate);
          keptChars += size;
        }
      }
      next = { ...next, tools: keptTools };
    }
  }

  const truncateContent = (content: unknown, maxChars: number): unknown => {
    if (typeof content === "string" && content.length > maxChars) {
      const keep = Math.max(256, maxChars - RESPONSES_TRUNCATION_SUFFIX.length);
      return `${content.slice(0, keep)}${RESPONSES_TRUNCATION_SUFFIX}`;
    }
    if (Array.isArray(content)) {
      const textParts = content
        .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .filter((text) => text.length > 0)
        .join("\n");
      if (textParts.length > maxChars) {
        const keep = Math.max(256, maxChars - RESPONSES_TRUNCATION_SUFFIX.length);
        return `${textParts.slice(0, keep)}${RESPONSES_TRUNCATION_SUFFIX}`;
      }
    }
    return content;
  };

  // 2. Cap oversized system/developer messages if still over budget.
  if (JSON.stringify(next).length > inputBudgetChars && Array.isArray(next.messages)) {
    const systemBudgetChars = Math.max(1_024, Math.floor(inputBudgetChars * 0.25));
    next = {
      ...next,
      messages: next.messages.map((msg) => {
        if (!isRecord(msg)) return msg;
        if (msg.role === "system" || msg.role === "developer") {
          const trimmed = truncateContent(msg.content, systemBudgetChars);
          return trimmed === msg.content ? msg : { ...msg, content: trimmed };
        }
        return msg;
      }),
    };
  }

  // 3. Trim oldest non-system messages while keeping system messages + newest fitting turns.
  if (JSON.stringify(next).length > inputBudgetChars && Array.isArray(next.messages)) {
    const systemMsgs: unknown[] = [];
    const nonSystemMsgs: unknown[] = [];
    for (const msg of next.messages) {
      if (isRecord(msg) && (msg.role === "system" || msg.role === "developer")) {
        systemMsgs.push(msg);
      } else {
        nonSystemMsgs.push(msg);
      }
    }
    const baseWithoutNonSystem = JSON.stringify({ ...next, messages: systemMsgs }).length;
    const remainingChars = Math.max(2_048, inputBudgetChars - baseWithoutNonSystem);
    const kept: unknown[] = [];
    let usedChars = 0;
    for (let index = nonSystemMsgs.length - 1; index >= 0; index -= 1) {
      let item = nonSystemMsgs[index]!;
      let itemLen = JSON.stringify(item).length + 1;
      if (kept.length === 0 && itemLen > remainingChars && isRecord(item)) {
        const maxItemChars = Math.max(1_024, remainingChars - 256);
        item = { ...item, content: truncateContent(item.content, maxItemChars) };
        itemLen = JSON.stringify(item).length + 1;
      }
      if (kept.length === 0 || usedChars + itemLen <= remainingChars) {
        kept.unshift(item);
        usedChars += itemLen;
      } else {
        break;
      }
    }
    next = { ...next, messages: [...systemMsgs, ...kept] };
  }

  return next;
}

function encodePreparedBody(
  protocol: InferenceApiProtocol,
  parsed: Record<string, unknown>,
  raw: Uint8Array | undefined,
  promptEstimate: number,
  responsesContextWindow?: number,
) {
  const model =
    typeof parsed.model === "string" && parsed.model.trim() !== ""
      ? parsed.model.trim()
      : "unknown";
  const streaming = parsed.stream === true;
  const maxOutputTokens = Math.max(
    tokenCount(parsed.max_tokens),
    tokenCount(parsed.max_completion_tokens),
    tokenCount(parsed.max_output_tokens),
  );
  const shape = {
    model,
    streaming,
    parsed,
    staticPrefix: inferenceStaticPrefix(protocol, parsed),
    previousResponseId:
      protocol === "responses" && typeof parsed.previous_response_id === "string"
        ? parsed.previous_response_id
        : undefined,
    contextTokens: promptEstimate + maxOutputTokens,
    namespaces: undefined,
  };
  if (protocol === "responses") {
    // Codex sends MCP tools as a namespace, which function-only servers reject, and sends multiple
    // `developer` items that break local Jinja templates expecting a single leading system prompt.
    const flat = flattenNamespaceTools(parsed);
    const baseBody = flat?.body ?? parsed;
    const coalesced = coalesceResponsesDeveloperMessages(baseBody);
    const candidateBody = coalesced ?? baseBody;
    const fitted =
      responsesContextWindow !== undefined
        ? fitResponsesBodyToContextWindow(candidateBody, responsesContextWindow)
        : undefined;
    if (flat !== undefined || coalesced !== undefined || fitted !== undefined) {
      const nextBody = fitted ?? candidateBody;
      const body = new TextEncoder().encode(JSON.stringify(nextBody));
      return {
        ...shape,
        ...(fitted === undefined
          ? {}
          : {
              staticPrefix: inferenceStaticPrefix(protocol, nextBody),
              contextTokens: Math.ceil(body.length / 4) + maxOutputTokens,
            }),
        body,
        namespaces: flat?.names,
      };
    }
  }
  let workingParsed = parsed;
  let chatFitted = false;
  if (protocol === "chat-completions" && responsesContextWindow !== undefined) {
    const fitted = fitChatCompletionsBodyToContextWindow(parsed, responsesContextWindow);
    if (fitted !== undefined) {
      workingParsed = fitted;
      chatFitted = true;
    }
  }
  const options = workingParsed.stream_options;
  if (
    streaming &&
    (protocol === "chat-completions" || protocol === "completions") &&
    (options === undefined || (isRecord(options) && options.include_usage === undefined))
  ) {
    const nextBody = {
      ...workingParsed,
      stream_options: { ...(isRecord(options) ? options : {}), include_usage: true },
    };
    const encoded = new TextEncoder().encode(JSON.stringify(nextBody));
    return {
      ...shape,
      ...(chatFitted
        ? {
            parsed: workingParsed,
            staticPrefix: inferenceStaticPrefix(protocol, workingParsed),
            contextTokens: Math.ceil(encoded.length / 4) + maxOutputTokens,
          }
        : {}),
      body: encoded,
    };
  }
  if (chatFitted) {
    const encoded = new TextEncoder().encode(JSON.stringify(workingParsed));
    return {
      ...shape,
      parsed: workingParsed,
      staticPrefix: inferenceStaticPrefix(protocol, workingParsed),
      contextTokens: Math.ceil(encoded.length / 4) + maxOutputTokens,
      body: encoded,
    };
  }
  return { ...shape, body: raw ?? new TextEncoder().encode(JSON.stringify(workingParsed)) };
}

/** Model and stream flag for accounting, plus the body to send: OpenAI streams ask for usage. */
function prepareBody(protocol: InferenceApiProtocol, raw: Uint8Array) {
  // A cheap upper bound: about four bytes per token.
  const promptEstimate = Math.ceil(raw.length / 4);
  const unparsed = {
    model: "unknown",
    streaming: false,
    parsed: undefined as Record<string, unknown> | undefined,
    body: raw,
    staticPrefix: undefined,
    previousResponseId: undefined,
    contextTokens: promptEstimate,
    namespaces: undefined,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return unparsed;
  }
  if (!isRecord(parsed)) return unparsed;
  return encodePreparedBody(protocol, parsed, raw, promptEstimate);
}

const STOP_MESSAGES: Record<WatchdogReason, string> = {
  loop: "Alstead Workshop stopped this reply: the model kept repeating the same text.",
  "reasoning-limit":
    "Alstead Workshop stopped this reply: the model reasoned at length without answering.",
  idle: "Alstead Workshop stopped this reply: the model server stopped sending anything.",
  "max-duration":
    "Alstead Workshop stopped this reply: the run exceeded the 2-hour maximum duration ceiling.",
};

/** The protocol's own error event, so the harness ends the turn instead of taking it as done. */
function stopNotice(protocol: InferenceApiProtocol, reason: WatchdogReason): Uint8Array {
  const message = STOP_MESSAGES[reason];
  const event =
    protocol === "responses"
      ? `event: error\ndata: ${JSON.stringify({ type: "error", code: `t3_watchdog_${reason}`, message })}\n\n`
      : protocol === "messages"
        ? `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message } })}\n\n`
        : `data: ${JSON.stringify({ error: { message, type: "t3_watchdog", code: reason } })}\n\n`;
  return new TextEncoder().encode(event);
}

const bytesToHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Extracts a concise, accurate upstream connection failure reason without leaking secrets. */
function describeUpstreamError(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const record = current as {
      readonly code?: unknown;
      readonly cause?: unknown;
      readonly reason?: unknown;
    };
    if (typeof record.code === "string" && record.code.trim() !== "") {
      return `Could not reach the model server. (${record.code})`;
    }
    current = record.reason ?? record.cause;
  }
  return "Could not reach the model server.";
}

/** Marks a wait the credential's revocation ended: its session stopped or the server is closing. */
const REVOKED = "revoked" as const;

export class InferenceGateway extends Context.Service<
  InferenceGateway,
  {
    /** The scope is the request's: it closes once the response is written or abandoned. */
    readonly handle: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope>;
  }
>()("t3/inference/InferenceGateway") {}

const make = Effect.gen(function* () {
  const credentials = yield* McpSessionRegistry.McpSessionRegistry;
  const admission = yield* InferenceAdmission.InferenceAdmission;
  const requestLog = yield* InferenceRequests.InferenceRequestLog;
  const crypto = yield* Crypto.Crypto;
  const routing = yield* InferenceRouting.InferenceRouting;
  const stops = yield* InferenceStops.InferenceStops;
  const threads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const taskRouterOption = yield* Effect.serviceOption(TaskModelRouter.TaskModelRouter);
  const telemetryOption = yield* Effect.serviceOption(LocalComputeTelemetry.LocalComputeTelemetry);
  const serverRegistryOption = yield* Effect.serviceOption(InferenceServerRegistry);
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  // Log rows are written beside the request, never in its path: a busy database must not hold up
  // the end of a reply or the release of a cancelled one.
  const logScope = yield* Effect.scope;
  // Redirects are refused, not followed, so the upstream key never reaches another origin.
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.transformResponse(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );

  /** A short fingerprint of the static prefix, for prompt cache health; never the text itself. */
  const fingerprint = (text: string) =>
    crypto.digest("SHA-256", new TextEncoder().encode(text)).pipe(
      Effect.map((bytes) => bytesToHex(bytes).slice(0, 16)),
      Effect.orElseSucceed(() => null),
    );

  /**
   * Server-side only: a run started by a scheduled task is scheduled, any other run interactive.
   * A delegated child thread also names the parent run that spawned it.
   */
  const attribute = Effect.fn("InferenceGateway.attribute")(function* (
    caller: McpSessionRegistry.InferenceCaller,
  ) {
    const unattributed = { runId: null, parentRunId: null };
    if (caller.threadId === undefined) {
      // An instance-held credential serves a harness process shared by its threads' chats.
      const purpose: InferenceRequestPurpose =
        caller.providerInstanceId === undefined ? "background" : "interactive";
      return { purpose, ...unattributed };
    }
    if (Option.isNone(threads)) return { purpose: "interactive" as const, ...unattributed };
    const threadId = caller.threadId;
    const shell = yield* threads.value
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const runId: RunId | null = shell?.activeRunId ?? null;
    const parentRunId: RunId | null =
      shell?.lineage.relationshipToParent === "subagent"
        ? yield* threads.value.getThreadRecords(threadId, ["contextTransfers"]).pipe(
            Effect.map(
              (records) =>
                records.contextTransfers.findLast(
                  (transfer) =>
                    transfer.type === "subagent_spawn" &&
                    transfer.status === "consumed" &&
                    transfer.targetThreadId === threadId,
                )?.sourcePoint.runId ?? null,
            ),
            Effect.orElseSucceed(() => null),
          )
        : null;
    if (runId === null) return { purpose: "interactive" as const, runId, parentRunId };
    const scheduled = yield* threads.value
      .getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [runId],
        messageRoles: ["user"],
      })
      .pipe(
        Effect.map((records) => {
          const run = records.runs.find((candidate) => candidate.id === runId);
          return records.messages.some(
            (message) => message.id === run?.userMessageId && message.scheduledTaskId !== undefined,
          );
        }),
        Effect.orElseSucceed(() => false),
      );
    return {
      purpose: scheduled ? ("scheduled" as const) : ("interactive" as const),
      runId,
      parentRunId,
    };
  });

  const upstreamHeaders = (request: HttpServerRequest.HttpServerRequest, apiKey: string) => {
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    if (apiKey !== "") {
      headers.authorization = `Bearer ${apiKey}`;
      headers["x-api-key"] = apiKey;
    }
    return headers;
  };

  const sanitizeHeaderValue = (value: string) => value.replace(/[\r\n\0]+/g, " ").trim();

  const responseHeaders = (
    headers: Readonly<Record<string, string | undefined>>,
    receipt?: RoutingReceipt,
  ) => {
    const kept: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined && !DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
        kept[name] = value;
      }
    }
    // Generation streams must reach the agent token by token, never buffered or compressed.
    kept["cache-control"] = "no-store, no-transform";
    if (receipt !== undefined) {
      kept["x-alstead-routing-receipt-id"] = sanitizeHeaderValue(receipt.receiptId);
      kept["x-alstead-routing-lane"] = sanitizeHeaderValue(receipt.decidedLane);
      kept["x-alstead-routing-model"] = sanitizeHeaderValue(receipt.selectedModel);
      kept["x-alstead-routing-scorer"] = sanitizeHeaderValue(receipt.scorerMode);
      kept["x-alstead-stakes-triggered"] = String(receipt.stakesTriggered);
    }
    return kept;
  };

  const handle = Effect.fn("InferenceGateway.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const receivedAt = yield* Clock.currentTimeMillis;
    const path = new URL(request.url, "http://gateway").pathname;
    const match = /^\/inference\/([^/]+)\/v1\/(.+)$/.exec(path);
    if (match === null) return errorResponse(404, "not_found", "Unknown inference route.");
    const serverId = InferenceServerId.make(decodeURIComponent(match[1]!));
    const route = match[2]!;
    const protocol = GENERATION_PATHS[route];
    const listsModels = route === "models";
    if (!listsModels && protocol === undefined) {
      return errorResponse(404, "not_found", "The inference gateway does not forward this route.");
    }
    if ((listsModels && request.method !== "GET") || (!listsModels && request.method !== "POST")) {
      return errorResponse(405, "method_not_allowed", "Method not allowed.");
    }

    const presented = yield* credentials.resolveInference(presentedToken(request));
    if (presented === undefined) {
      return errorResponse(401, "authentication_error", "Missing or unknown gateway credential.");
    }
    const harnessSessionId = request.headers[HARNESS_SESSION_HEADER];
    const sessionThread =
      presented.threadId === undefined &&
      presented.providerInstanceId !== undefined &&
      harnessSessionId !== undefined
        ? yield* credentials.harnessSessionThread(presented.providerInstanceId, harnessSessionId)
        : undefined;
    // A request attributed to a thread also stops when that thread's session does, as it would
    // through the thread's own credential.
    const threadRevoked =
      sessionThread === undefined
        ? undefined
        : yield* credentials.threadInferenceRevoked(sessionThread);
    const caller =
      sessionThread === undefined
        ? presented
        : {
            ...presented,
            threadId: sessionThread,
            ...(threadRevoked === undefined
              ? {}
              : { revoked: Effect.raceFirst(presented.revoked, threadRevoked) }),
          };
    if (caller.serverId !== serverId) {
      return errorResponse(403, "permission_error", "This credential is for another server.");
    }
    // The settings the credential was issued with, not the current ones: edits reach new sessions.
    const config = caller.pinned;
    const endpoint = parseBaseUrl(config.baseUrl);
    if ("error" in endpoint) {
      return errorResponse(404, "not_found", "This model server is off or not registered.");
    }

    if (listsModels) {
      // Listing costs no generation, so it bypasses admission and the request log.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const response = yield* HttpClient.withScope(client).execute(
            HttpClientRequest.get(`${endpoint.base}/models`).pipe(
              HttpClientRequest.setHeaders(upstreamHeaders(request, config.apiKey.trim())),
            ),
          );
          if (response.status >= 300 && response.status < 400) {
            return errorResponse(
              502,
              "upstream_error",
              "The model server answered with a redirect.",
            );
          }
          return HttpServerResponse.text(yield* response.text, {
            status: response.status,
            headers: responseHeaders(response.headers),
          });
        }),
      ).pipe(
        Effect.catchCause(() =>
          Effect.succeed(errorResponse(502, "upstream_error", "The server did not answer.")),
        ),
      );
    }

    const raw = yield* readBounded(request).pipe(Effect.result);
    if (raw._tag === "Failure") {
      return raw.failure === "too_large"
        ? errorResponse(413, "request_too_large", "The request body is too large.")
        : errorResponse(400, "invalid_request_error", "Could not read the request body.");
    }
    let prepared = prepareBody(protocol!, raw.success);
    let effectiveServerId = serverId;
    let effectiveConfig = config;
    let routingReceipt: RoutingReceipt | undefined;

    const activeRouter =
      Option.getOrUndefined(taskRouterOption) ?? sharedTaskRoutingRuntime?.router;
    const activeTelemetry =
      Option.getOrUndefined(telemetryOption) ?? sharedTaskRoutingRuntime?.telemetry;

    if (
      prepared.parsed !== undefined &&
      (activeRouter !== undefined || activeTelemetry !== undefined)
    ) {
      const policy =
        activeRouter !== undefined
          ? yield* activeRouter.getPolicy
          : yield* activeTelemetry!.getPolicy();
      const sentinelRequested = isAutoJevModelId(prepared.model);
      const shouldRoute = sentinelRequested
        ? policy.enabled
        : policy.enabled && policy.mode === "auto-jev";

      if (shouldRoute) {
        const routingInput = extractTaskRoutingInput(protocol!, prepared.parsed);
        let receipt: RoutingReceipt | undefined;
        if (activeRouter !== undefined) {
          const servers = Option.isSome(serverRegistryOption)
            ? yield* serverRegistryOption.value.current
            : [];
          const tokensPerSecond = getRecentDecodeTokensPerSecond();
          receipt = yield* activeRouter.route(routingInput, {
            servers,
            tokensPerSecond,
          });
          if (activeTelemetry !== undefined) {
            yield* activeTelemetry
              .recordReceipt(receipt)
              .pipe(Effect.orElseSucceed(() => undefined));
          }
        } else if (activeTelemetry !== undefined) {
          const routed = yield* activeTelemetry
            .routeTask(routingInput)
            .pipe(Effect.orElseSucceed(() => undefined));
          receipt = routed?.receipt;
        }

        if (receipt !== undefined) {
          routingReceipt = receipt;
          if (receipt.selectedModel !== "" && receipt.selectedModel !== "unassigned") {
            prepared = encodePreparedBody(
              protocol!,
              { ...prepared.parsed, model: receipt.selectedModel },
              undefined,
              Math.ceil(raw.success.length / 4),
            );
          }
          // Switch target server if a different registered, enabled server owns the routed lane model.
          if (
            receipt.isLocal &&
            receipt.selectedServerId !== undefined &&
            receipt.selectedServerId !== serverId &&
            prepared.previousResponseId === undefined &&
            Option.isSome(settingsOption)
          ) {
            const currentSettings = yield* settingsOption.value.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            const targetConfig = currentSettings?.inferenceServers[receipt.selectedServerId];
            if (
              targetConfig !== undefined &&
              targetConfig.enabled &&
              !("error" in parseBaseUrl(targetConfig.baseUrl))
            ) {
              effectiveServerId = receipt.selectedServerId;
              effectiveConfig = targetConfig;
            }
          }
        }
      }
    }

    if (
      (protocol === "responses" || protocol === "chat-completions") &&
      prepared.parsed !== undefined &&
      Option.isSome(serverRegistryOption)
    ) {
      const snapshots = yield* serverRegistryOption.value.current;
      const targetSnapshot = snapshots.find((s) => s.id === effectiveServerId);
      const targetModel = targetSnapshot?.models.find(
        (m) => prepared.model === m.id || prepared.model.endsWith(`/${m.id}`),
      );
      const servedContextWindow = targetModel?.servedContextWindow;
      const fitThresholdChars =
        protocol === "chat-completions"
          ? Math.max(2_048, Math.floor((servedContextWindow ?? 0) * 0.65)) * 3
          : Math.max(2_048, Math.floor((servedContextWindow ?? 0) * 0.75)) * 4;
      if (servedContextWindow !== undefined && prepared.body.length > fitThresholdChars) {
        prepared = encodePreparedBody(
          protocol,
          prepared.parsed,
          undefined,
          Math.ceil(prepared.body.length / 4),
          servedContextWindow,
        );
      }
    }

    const staticPrefixHash =
      prepared.staticPrefix === undefined ? null : yield* fingerprint(prepared.staticPrefix);
    const { purpose, runId, parentRunId } = yield* attribute(caller);
    const requestId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    // Only streamed replies can run away; a disabled watchdog leaves the server to its limits.
    const watching = prepared.streaming && effectiveConfig.watchdog?.enabled !== false;
    const watchdog = makeInferenceWatchdog();
    let pendingStop: WatchdogReason | undefined;
    let progressed = false;
    const meter = makeUsageMeter(
      protocol!,
      prepared.streaming,
      watching
        ? (channel, text) => {
            progressed = true;
            pendingStop ??= watchdog.onDelta(channel, text);
          }
        : undefined,
    );
    const stopSignal = yield* Deferred.make<WatchdogReason>();
    // "finished" latches a normal end so a simultaneous idle tick cannot record a false stop.
    const stoppedFor = yield* Ref.make<WatchdogReason | "finished" | undefined>(undefined);
    const lastProgressAt = yield* Ref.make(receivedAt);
    const stopFor = (reason: WatchdogReason) =>
      Ref.modify(stoppedFor, (current) => [current === undefined, current ?? reason]).pipe(
        Effect.flatMap((first) =>
          first ? Deferred.succeed(stopSignal, reason).pipe(Effect.asVoid) : Effect.void,
        ),
      );
    const milestones = yield* Ref.make<{
      admittedAt?: number;
      dispatchedAt?: number;
      firstContentAt?: number;
    }>({});
    const served = yield* Ref.make<{
      serverId: InferenceServerId;
      fallbackFrom: InferenceServerId | null;
    }>({ serverId: effectiveServerId, fallbackFrom: null });
    const revokedMidStream = yield* Ref.make(false);
    // The lease: the admission slot and the upstream fetch live in `lifetime`. The first terminal
    // writer records the request and closes it, which frees the slot and aborts the fetch; any
    // later writer is a no-op.
    const lifetime = yield* Scope.make();
    const settled = yield* Ref.make(false);
    const finish = Effect.fnUntraced(function* (
      status: InferenceRequests.InferenceRequestStatus,
      stopReason: WatchdogReason | null = null,
    ) {
      if (yield* Ref.getAndSet(settled, true)) return;
      const completedAt = yield* Clock.currentTimeMillis;
      const marks = yield* Ref.get(milestones);
      const target = yield* Ref.get(served);
      yield* Scope.close(lifetime, Exit.void);
      const usage = meter.finish();
      const responseId = meter.responseId();
      if (responseId !== undefined) yield* routing.rememberResponse(responseId, target.serverId);
      const decodeMs =
        marks.firstContentAt === undefined || status !== "completed"
          ? null
          : completedAt - marks.firstContentAt;
      if (status === "completed") {
        recordRecentDecodeSpeed({
          serverId: target.serverId,
          model: prepared.model,
          completionTokens: usage.completionTokens,
          decodeMs,
          recordedAt: completedAt,
        });
      }
      const row = {
        requestId,
        serverId: target.serverId,
        model: prepared.model,
        threadId: caller.threadId ?? null,
        runId,
        parentRunId,
        purpose,
        status,
        fallbackFrom: target.fallbackFrom,
        staticPrefixHash,
        receivedAt,
        queueWaitMs: marks.admittedAt === undefined ? null : marks.admittedAt - receivedAt,
        ttftMs:
          marks.firstContentAt === undefined || marks.dispatchedAt === undefined
            ? null
            : marks.firstContentAt - marks.dispatchedAt,
        decodeMs,
        durationMs: completedAt - receivedAt,
        ...usage,
        stopReason,
      };
      yield* requestLog.record(row).pipe(Effect.forkIn(logScope));
      if (status === "completed" && caller.threadId !== undefined && runId !== null) {
        yield* stops.recovered({ threadId: caller.threadId, runId, receivedAtMs: receivedAt });
      }
    }, Effect.uninterruptible);
    // The request scope closes even when the body is never read, e.g. the client left before it.
    yield* Scope.addFinalizer(yield* Scope.Scope, finish("cancelled"));
    // Hashed only when a stop needs it: a refusal check after a recent stop, or recording one.
    const digest = yield* Effect.cached(
      crypto.digest("SHA-256", raw.success).pipe(
        Effect.map(bytesToHex),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    // A harness resending the request the watchdog just stopped would only run it away again.
    // Anything else from the thread, such as the user's next message, still goes through.
    if (yield* stops.refusesRetry({ threadId: caller.threadId, digest, nowMs: receivedAt })) {
      yield* finish("rejected");
      return errorResponse(
        400,
        "t3_watchdog_stopped",
        "Alstead Workshop stopped this reply a moment ago. Send a new message to continue.",
      );
    }
    /** Ends a wait as soon as the credential is revoked, instead of holding a stopped thread's slot. */
    const untilRevoked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.raceFirst(caller.revoked.pipe(Effect.andThen(Effect.fail(REVOKED)))));
    const revokedResponse = Effect.as(
      finish("cancelled"),
      errorResponse(409, "request_cancelled", "The session behind this request has ended."),
    );

    const plan = yield* routing
      .plan({
        primary: effectiveServerId,
        pinned: effectiveConfig,
        protocol: protocol!,
        model: prepared.model,
        previousResponseId: prepared.previousResponseId,
        contextTokens: prepared.contextTokens,
      })
      .pipe(Effect.result);
    if (plan._tag === "Failure") {
      yield* finish("rejected");
      return plan.failure.reason === "not_registered"
        ? errorResponse(404, "not_found", plan.failure.message)
        : errorResponse(503, "server_unavailable", plan.failure.message);
    }

    const recordStop = Effect.fn("InferenceGateway.recordStop")(function* (reason: WatchdogReason) {
      const target = yield* Ref.get(served);
      yield* stops.record({
        threadId: caller.threadId,
        runId,
        digest: yield* digest,
        serverId: target.serverId,
        model: prepared.model,
        reason,
        atMs: yield* Clock.currentTimeMillis,
      });
    });

    // Only failures before the request reaches a server move it to the next target, and a
    // target that is not ready is skipped only when another follows it: a busy primary queues.
    let upstream: HttpClientResponse.HttpClientResponse | undefined;
    for (const [index, target] of plan.success.entries()) {
      const next = plan.success[index + 1];
      if (next !== undefined && !target.ready) continue;
      yield* Ref.set(served, { serverId: target.serverId, fallbackFrom: target.fallbackFrom });
      // Fast-fail dead or blackholed local endpoints in <= 10s with the exact error cause
      // instead of hanging for the 5-minute generation first-content window.
      if (!target.ready) {
        const health = yield* checkEndpointHealth(
          client,
          target.base,
          target.apiKey,
          PREFLIGHT_HEALTH_TIMEOUT,
        ).pipe(untilRevoked, Effect.result);
        if (health._tag === "Failure") {
          if (health.failure === REVOKED) return yield* revokedResponse;
          yield* finish("failed");
          return errorResponse(502, "upstream_error", describeUpstreamError(health.failure));
        }
        if (!health.success.ok) {
          yield* finish("failed");
          return errorResponse(
            health.success.timedOut ? 504 : 502,
            health.success.timedOut ? "preflight_timeout" : "upstream_error",
            health.success.reason,
          );
        }
      }
      const attempt = yield* Scope.fork(lifetime);
      const admitted = yield* admission
        .admit({ serverId: target.serverId, purpose, threadId: caller.threadId })
        .pipe(Scope.provide(attempt), untilRevoked, Effect.result);
      if (admitted._tag === "Failure") {
        if (admitted.failure === REVOKED) return yield* revokedResponse;
        yield* finish("rejected");
        return errorResponse(503, "overloaded_error", admitted.failure.message);
      }
      const dispatchedAt = yield* Clock.currentTimeMillis;
      yield* Ref.set(milestones, { admittedAt: dispatchedAt, dispatchedAt });

      const execute = HttpClient.withScope(client)
        .execute(
          HttpClientRequest.post(`${target.base}/${route}`).pipe(
            HttpClientRequest.setHeaders(upstreamHeaders(request, target.apiKey)),
            HttpClientRequest.bodyUint8Array(prepared.body, "application/json"),
          ),
        )
        .pipe(untilRevoked);
      // A server holding back its headers holds the slot too, so the first-content limit starts
      // at dispatch rather than after the response object arrives.
      const answered = yield* (
        watching
          ? execute.pipe(Effect.timeoutOption(Duration.millis(FIRST_CONTENT_TIMEOUT_MS)))
          : Effect.asSome(execute)
      ).pipe(Scope.provide(attempt), Effect.result);
      if (answered._tag === "Success") {
        if (Option.isSome(answered.success)) {
          upstream = answered.success.value;
          break;
        }
        yield* recordStop("idle");
        yield* finish("failed", "idle");
        return errorResponse(
          504,
          "t3_watchdog_idle",
          "Alstead Workshop stopped this reply: the model server sent nothing for 5 minutes.",
        );
      }
      if (answered.failure === REVOKED) return yield* revokedResponse;
      if (next === undefined || !InferenceRouting.isPreDispatchFailure(answered.failure)) {
        yield* finish("failed");
        return errorResponse(502, "upstream_error", describeUpstreamError(answered.failure));
      }
      yield* Scope.close(attempt, Exit.void);
    }
    if (upstream === undefined) {
      yield* finish("failed");
      return errorResponse(502, "upstream_error", "Could not reach the model server.");
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      yield* finish("failed");
      return errorResponse(502, "upstream_error", "The model server answered with a redirect.");
    }
    const succeeded = upstream.status < 400;
    if (watching && succeeded) {
      const startedAt = (yield* Ref.get(milestones)).dispatchedAt ?? receivedAt;
      yield* Ref.set(lastProgressAt, startedAt);
      // The fiber lives in the request lease, so every terminal path stops it.
      yield* Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep("5 seconds");
          const now = yield* Clock.currentTimeMillis;
          const marks = yield* Ref.get(milestones);
          if (now - startedAt > DEFAULT_RUN_MAX_DURATION_MS) {
            return yield* stopFor("max-duration");
          }
          const limit =
            marks.firstContentAt === undefined ? FIRST_CONTENT_TIMEOUT_MS : IDLE_TIMEOUT_MS;
          if (now - (yield* Ref.get(lastProgressAt)) > limit) return yield* stopFor("idle");
        }
      }).pipe(Effect.forkIn(lifetime));
    }
    const body = upstream.stream.pipe(
      // Untraced per chunk: the request span already covers the stream.
      Stream.tap((chunk) => {
        const first = meter.push(chunk);
        const moved = progressed;
        progressed = false;
        const reason = pendingStop;
        return Effect.gen(function* () {
          if (first || moved) {
            const now = yield* Clock.currentTimeMillis;
            if (first) {
              yield* Ref.update(milestones, (marks) => ({ ...marks, firstContentAt: now }));
            }
            yield* Ref.set(lastProgressAt, now);
          }
          if (reason !== undefined) yield* stopFor(reason);
        });
      }),
      (stream) =>
        watching ? stream.pipe(Stream.interruptWhen(Deferred.await(stopSignal))) : stream,
      // A stopped reply ends with the protocol's error, so the harness never takes it as done.
      Stream.concat(
        Stream.unwrap(
          Ref.modify(stoppedFor, (current) => [current, current ?? "finished"] as const).pipe(
            Effect.map((reason) =>
              reason === undefined || reason === "finished"
                ? Stream.empty
                : Stream.make(stopNotice(protocol!, reason)),
            ),
          ),
        ),
      ),
      (stream) => {
        if (prepared.namespaces === undefined) return stream;
        const restorer = makeResponseRestorer(prepared.namespaces, prepared.streaming);
        return stream.pipe(
          Stream.map(restorer.push),
          Stream.concat(Stream.sync(restorer.flush)),
          Stream.filter((chunk) => chunk.length > 0),
        );
      },
      Stream.interruptWhen(caller.revoked.pipe(Effect.andThen(Ref.set(revokedMidStream, true)))),
      Stream.onExit((exit) =>
        Effect.all([Ref.get(stoppedFor), Ref.get(revokedMidStream)]).pipe(
          Effect.flatMap(([reason, revoked]) =>
            reason !== undefined && reason !== "finished"
              ? recordStop(reason).pipe(Effect.andThen(finish("failed", reason)))
              : finish(
                  revoked
                    ? "cancelled"
                    : Exit.isSuccess(exit)
                      ? succeeded
                        ? "completed"
                        : "failed"
                      : Exit.hasInterrupts(exit)
                        ? meter.finished() && succeeded
                          ? "completed"
                          : "cancelled"
                        : "failed",
                ),
          ),
        ),
      ),
    );
    return HttpServerResponse.stream(body, {
      status: upstream.status,
      headers: responseHeaders(upstream.headers, routingReceipt),
      ...(upstream.headers["content-type"] === undefined
        ? {}
        : { contentType: upstream.headers["content-type"] }),
    });
  });

  return InferenceGateway.of({ handle });
});

export const layer = Layer.effect(InferenceGateway, make);

/** Outside environment auth: the gateway credential is the only key, as with /mcp. */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const gateway = yield* InferenceGateway;
    return HttpRouter.add("*", `${INFERENCE_ROUTE_PREFIX}/*`, (request) => gateway.handle(request));
  }),
);
