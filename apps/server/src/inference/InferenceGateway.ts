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
  DEFAULT_TASK_ROUTING_POLICY,
  type InferenceApiProtocol,
  type InferenceRequestPurpose,
  InferenceServerId,
  type InferenceServerModel,
  type InferenceServerSnapshot,
  isPrivateNetworkAddress,
  type LoadedLocalModel,
  type RouteTaskInput,
  type RoutingReceipt,
  type RunId,
  type TaskRoutingPolicy,
  type UnifiedMemoryTelemetry,
} from "@alstead/contracts";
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
  readonly onUsageLimitFailover?: (decision: TaskModelRouter.UsageLimitFailoverDecision) => void;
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
  "x-alstead-cloud-fallback-model",
  "x-alstead-cloud-fallback-endpoint",
  "x-alstead-memory-guardrail",
  "x-alstead-protocol-bridge",
  "x-alstead-failover-reason",
  "x-alstead-failover-from",
  "x-alstead-failover-to",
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
  /^(shell|exec|exec_command|write_stdin|apply_patch|update_plan|read_file|write_file|edit_file|list_dir|grep|glob|find|bash|(?:mcp__alstead__|alstead_)?halo_[a-z0-9_]+)$/i;

const RESPONSES_TRUNCATION_SUFFIX = "\n\n[Truncated to fit local model context window]";

/** Conservative fallback context window when a local server omits `servedContextWindow` (e.g. Ollama without `num_ctx`). */
export const DEFAULT_CONSERVATIVE_LOCAL_CONTEXT_WINDOW = 32_768;

/**
 * Fixed character-equivalent budget charged per multimodal image/audio attachment when estimating
 * prompt context size (~256-340 tokens), so megabytes of base64 bytes are never counted as text.
 */
const MULTIMODAL_PART_BUDGET_CHARS = 1_024;
const DATA_MEDIA_URL_PATTERN = /^data:(?:image|audio|video)\/[^;]+;base64,/i;
const MULTIMODAL_PART_TYPES = new Set([
  "image_url",
  "input_image",
  "image",
  "input_audio",
  "audio",
]);
const LOCAL_ENGINE_NAMES = new Set(["ollama", "lm studio", "llama.cpp", "mlx", "vllm", "sglang"]);

function isMultimodalContentPart(part: unknown): boolean {
  if (!isRecord(part)) return false;
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  if (MULTIMODAL_PART_TYPES.has(type)) return true;
  if (part.image_url !== undefined && part.image_url !== null) return true;
  if (part.input_image !== undefined && part.input_image !== null) return true;
  if (part.input_audio !== undefined && part.input_audio !== null) return true;
  if (
    isRecord(part.source) &&
    part.source.type === "base64" &&
    typeof part.source.data === "string"
  ) {
    return true;
  }
  return false;
}

/**
 * Estimates the text/JSON character budget of a request payload WITHOUT counting raw base64 image
 * or audio payloads as text characters. Each image/audio attachment is billed a bounded token
 * equivalent (`MULTIMODAL_PART_BUDGET_CHARS`) so multimodal prompts are never misclassified as
 * context-window overflows.
 */
export function estimateJsonBudgetChars(value: unknown, depth = 0): number {
  if (depth > 32) return 32;
  if (typeof value === "string") {
    if (DATA_MEDIA_URL_PATTERN.test(value)) {
      return MULTIMODAL_PART_BUDGET_CHARS;
    }
    return value.length + 2;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).length;
  }
  if (value === null || value === undefined) {
    return 4;
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) {
      total += estimateJsonBudgetChars(item, depth + 1) + 1;
    }
    return total;
  }
  if (isRecord(value)) {
    if (isMultimodalContentPart(value)) {
      return MULTIMODAL_PART_BUDGET_CHARS;
    }
    // Anthropic/OpenAI inline base64 source objects: { type: "base64", media_type, data }
    if (value.type === "base64" && typeof value.data === "string") {
      return MULTIMODAL_PART_BUDGET_CHARS;
    }
    let total = 2;
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (
        (key === "data" || key === "b64_json" || key === "base64") &&
        typeof entry === "string" &&
        entry.length > 2_048 &&
        /^[A-Za-z0-9+/=\r\n]+$/.test(entry.slice(0, 256))
      ) {
        total += key.length + 4 + MULTIMODAL_PART_BUDGET_CHARS;
        continue;
      }
      total += key.length + 4 + estimateJsonBudgetChars(entry, depth + 1);
    }
    return total;
  }
  return 8;
}

/**
 * Resolves a safe effective context window for local context fitting even when Ollama or another
 * local daemon omits `servedContextWindow`.
 */
export function resolveEffectiveContextWindow(
  model: InferenceServerModel | undefined,
  server?: InferenceServerSnapshot,
): number | undefined {
  if (
    model?.servedContextWindow !== undefined &&
    Number.isFinite(model.servedContextWindow) &&
    model.servedContextWindow > 0
  ) {
    return model.servedContextWindow;
  }
  if (
    model?.trainedContextWindow !== undefined &&
    Number.isFinite(model.trainedContextWindow) &&
    model.trainedContextWindow > 0
  ) {
    return Math.min(model.trainedContextWindow, DEFAULT_CONSERVATIVE_LOCAL_CONTEXT_WINDOW);
  }
  if (server !== undefined) {
    const engineLower = server.engine?.trim().toLowerCase() ?? "";
    const isLocalServer =
      server.onThisComputer === true ||
      LOCAL_ENGINE_NAMES.has(engineLower) ||
      isPrivateNetworkAddress(server.baseUrl);
    if (isLocalServer) {
      return DEFAULT_CONSERVATIVE_LOCAL_CONTEXT_WINDOW;
    }
  }
  return undefined;
}

/**
 * Truncates oversized text content to `maxChars` WITHOUT flattening multimodal content arrays.
 * Image/audio parts remain intact inside the returned array while only text parts are trimmed.
 */
function truncateContentPreservingMultimodal(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") {
    if (content.length <= maxChars) return content;
    const keep = Math.max(256, maxChars - RESPONSES_TRUNCATION_SUFFIX.length);
    return `${content.slice(0, keep)}${RESPONSES_TRUNCATION_SUFFIX}`;
  }
  if (!Array.isArray(content)) return content;

  let totalTextChars = 0;
  for (const part of content) {
    if (typeof part === "string") {
      totalTextChars += part.length;
    } else if (isRecord(part) && typeof part.text === "string" && !isMultimodalContentPart(part)) {
      totalTextChars += part.text.length;
    }
  }
  if (totalTextChars <= maxChars) return content;

  let remaining = Math.max(256, maxChars - RESPONSES_TRUNCATION_SUFFIX.length);
  let truncatedAny = false;
  const nextParts: unknown[] = [];

  for (const part of content) {
    // Always preserve multimodal parts (images, audio) verbatim.
    if (isMultimodalContentPart(part)) {
      nextParts.push(part);
      continue;
    }
    if (typeof part === "string") {
      if (remaining <= 0) {
        truncatedAny = true;
        continue;
      }
      if (part.length <= remaining) {
        nextParts.push(part);
        remaining -= part.length;
      } else {
        nextParts.push(`${part.slice(0, remaining)}${RESPONSES_TRUNCATION_SUFFIX}`);
        remaining = 0;
        truncatedAny = true;
      }
      continue;
    }
    if (isRecord(part) && typeof part.text === "string") {
      if (remaining <= 0) {
        truncatedAny = true;
        continue;
      }
      if (part.text.length <= remaining) {
        nextParts.push(part);
        remaining -= part.text.length;
      } else {
        nextParts.push({
          ...part,
          text: `${part.text.slice(0, remaining)}${RESPONSES_TRUNCATION_SUFFIX}`,
        });
        remaining = 0;
        truncatedAny = true;
      }
      continue;
    }
    nextParts.push(part);
  }

  return truncatedAny ? nextParts : content;
}

function isAssistantToolCallMessage(msg: unknown): boolean {
  if (!isRecord(msg) || msg.role !== "assistant") return false;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
  if (isRecord(msg.function_call)) return true;
  return false;
}

function isToolReplyMessage(msg: unknown): boolean {
  return isRecord(msg) && (msg.role === "tool" || msg.role === "function");
}

/**
 * Groups non-system chat messages into atomic units so an `assistant` message with `tool_calls`
 * and its corresponding `role: "tool"` reply(ies) are NEVER split apart during context trimming.
 */
function groupAtomicChatMessages(messages: ReadonlyArray<unknown>): Array<Array<unknown>> {
  const groups: Array<Array<unknown>> = [];
  let index = 0;
  while (index < messages.length) {
    const current = messages[index]!;
    if (isAssistantToolCallMessage(current)) {
      const group: Array<unknown> = [current];
      index += 1;
      while (index < messages.length && isToolReplyMessage(messages[index])) {
        group.push(messages[index]!);
        index += 1;
      }
      groups.push(group);
    } else {
      groups.push([current]);
      index += 1;
    }
  }
  return groups;
}

function isResponsesReasoningItem(item: unknown): boolean {
  return isRecord(item) && item.type === "reasoning";
}

function isResponsesToolCallItem(item: unknown): boolean {
  if (!isRecord(item) || typeof item.type !== "string") return false;
  return item.type === "function_call" || item.type === "custom_tool_call";
}

function isResponsesToolOutputItem(item: unknown): boolean {
  if (!isRecord(item) || typeof item.type !== "string") return false;
  return item.type === "function_call_output" || item.type === "custom_tool_call_output";
}

/**
 * Groups Responses `input` items so reasoning items, tool calls, and their outputs stay atomic
 * during context-window trimming.
 */
function groupAtomicResponsesInput(items: ReadonlyArray<unknown>): Array<Array<unknown>> {
  const groups: Array<Array<unknown>> = [];
  let index = 0;
  while (index < items.length) {
    const current = items[index]!;
    if (isResponsesReasoningItem(current)) {
      let lookahead = index + 1;
      while (lookahead < items.length && isResponsesReasoningItem(items[lookahead])) {
        lookahead += 1;
      }
      if (lookahead < items.length && isResponsesToolCallItem(items[lookahead])) {
        const group: Array<unknown> = [];
        while (index < lookahead) {
          group.push(items[index]!);
          index += 1;
        }
        while (index < items.length && isResponsesToolCallItem(items[index])) {
          group.push(items[index]!);
          index += 1;
        }
        while (index < items.length && isResponsesToolOutputItem(items[index])) {
          group.push(items[index]!);
          index += 1;
        }
        groups.push(group);
        continue;
      }
    }
    if (isResponsesToolCallItem(current)) {
      const group: Array<unknown> = [current];
      index += 1;
      while (index < items.length && isResponsesToolCallItem(items[index])) {
        group.push(items[index]!);
        index += 1;
      }
      while (index < items.length && isResponsesToolOutputItem(items[index])) {
        group.push(items[index]!);
        index += 1;
      }
      groups.push(group);
    } else {
      groups.push([current]);
      index += 1;
    }
  }
  return groups;
}

const MAX_COMPACT_NON_CORE_TOOL_CHARS = 2_048;

/**
 * Incrementally prunes oversized tool schemas:
 * 1. Keep core coding tools first (compacting long descriptions).
 * 2. Retain compact non-connector custom tools that still fit inside `toolsBudgetChars`,
 *    dropping bloated host MCP connector (`namespace__tool`) schemas first.
 */
function pruneToolsIncrementally(
  tools: ReadonlyArray<unknown>,
  toolsBudgetChars: number,
  toolNameOf: (tool: unknown) => string,
  compactTool: (tool: unknown) => unknown,
): Array<unknown> {
  const coreTools: Array<unknown> = [];
  const compactNonCoreTools: Array<unknown> = [];
  for (const tool of tools) {
    const name = toolNameOf(tool);
    if (CORE_LOCAL_RESPONSES_TOOL_PATTERN.test(name)) {
      coreTools.push(tool);
      continue;
    }
    if (name.includes("__")) {
      continue;
    }
    const candidate = compactTool(tool);
    if (estimateJsonBudgetChars(candidate) <= MAX_COMPACT_NON_CORE_TOOL_CHARS) {
      compactNonCoreTools.push(candidate);
    }
  }

  const keptTools: Array<unknown> = [];
  let keptChars = 2; // "[]"
  for (const tool of coreTools) {
    const candidate = compactTool(tool);
    const size = estimateJsonBudgetChars(candidate) + 1;
    if (keptChars + size <= toolsBudgetChars) {
      keptTools.push(candidate);
      keptChars += size;
    }
  }
  for (const candidate of compactNonCoreTools) {
    const size = estimateJsonBudgetChars(candidate) + 1;
    if (keptChars + size <= toolsBudgetChars) {
      keptTools.push(candidate);
      keptChars += size;
    }
  }
  return keptTools;
}

function truncateStringBudget(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const keep = Math.max(128, maxChars - RESPONSES_TRUNCATION_SUFFIX.length);
  return `${value.slice(0, keep)}${RESPONSES_TRUNCATION_SUFFIX}`;
}

function truncateJsonArgumentsBudget(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const overhead = 40;
  const keep = Math.max(64, maxChars - overhead);
  return JSON.stringify({ _truncated: true, preview: value.slice(0, keep) });
}

function truncateChatToolCalls(toolCalls: unknown, maxTotalChars: number): unknown {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return toolCalls;
  const perCallBudget = Math.max(256, Math.floor(maxTotalChars / toolCalls.length));
  let changed = false;
  const next = toolCalls.map((call) => {
    if (!isRecord(call) || !isRecord(call.function)) return call;
    if (
      typeof call.function.arguments !== "string" ||
      call.function.arguments.length <= perCallBudget
    ) {
      return call;
    }
    changed = true;
    return {
      ...call,
      function: {
        ...call.function,
        arguments: truncateJsonArgumentsBudget(call.function.arguments, perCallBudget),
      },
    };
  });
  return changed ? next : toolCalls;
}

function trimResponsesItemToBudget(item: unknown, itemBudgetChars: number): unknown {
  if (!isRecord(item)) return item;
  let updated: Record<string, unknown> = item;
  if (typeof updated.encrypted_content === "string" && updated.encrypted_content.length > 256) {
    const { encrypted_content: _dropped, ...withoutEncrypted } = updated;
    updated = withoutEncrypted;
  }

  const candidateFields: Array<
    readonly [key: "content" | "summary" | "output" | "arguments" | "text", size: number]
  > = [];
  if (updated.content !== undefined) {
    candidateFields.push(["content", estimateJsonBudgetChars(updated.content)]);
  }
  if (updated.summary !== undefined) {
    candidateFields.push(["summary", estimateJsonBudgetChars(updated.summary)]);
  }
  if (typeof updated.output === "string") {
    candidateFields.push(["output", updated.output.length + 2]);
  }
  if (typeof updated.arguments === "string") {
    candidateFields.push(["arguments", updated.arguments.length + 2]);
  }
  if (typeof updated.text === "string") {
    candidateFields.push(["text", updated.text.length + 2]);
  }

  const totalFieldChars = candidateFields.reduce((sum, [, size]) => sum + size, 0);
  if (totalFieldChars <= itemBudgetChars) {
    return updated;
  }

  const safeBudget = Math.max(256, itemBudgetChars - 64);
  const perFieldEqualBudget = Math.max(
    256,
    Math.floor(safeBudget / Math.max(1, candidateFields.length)),
  );
  const oversizedFields = candidateFields.filter(([, size]) => size > perFieldEqualBudget);
  const smallUsed = candidateFields
    .filter(([, size]) => size <= perFieldEqualBudget)
    .reduce((sum, [, size]) => sum + size, 0);
  const sharedOversizedBudget = Math.max(
    256,
    Math.floor((safeBudget - smallUsed) / Math.max(1, oversizedFields.length)),
  );

  for (const [key, size] of candidateFields) {
    if (size <= perFieldEqualBudget) continue;
    const fieldBudget = Math.max(256, sharedOversizedBudget);
    if (key === "content" || key === "summary") {
      updated = {
        ...updated,
        [key]: truncateContentPreservingMultimodal(updated[key], fieldBudget),
      };
    } else if (key === "arguments" && typeof updated.arguments === "string") {
      updated = {
        ...updated,
        arguments: truncateJsonArgumentsBudget(updated.arguments, fieldBudget),
      };
    } else if (typeof updated[key] === "string") {
      updated = {
        ...updated,
        [key]: truncateStringBudget(updated[key], fieldBudget),
      };
    }
  }
  return updated;
}

/**
 * Ensures an OpenAI Responses API payload fits inside a local server's `servedContextWindow`
 * (e.g. Ollama's 32,768 window). Returns `undefined` when the payload already fits within the
 * 65% input budget so normal requests pass through untouched.
 *
 * When Codex CLI or another client attaches huge host MCP tool schemas or oversized instructions
 * (e.g. >300k tokens on a trivial prompt), trims in priority order:
 * 1. Prune bloated non-core tools (preserving core coding tools within budget)
 * 2. Cap oversized `instructions`
 * 3. Trim oversized string `input` or oldest atomic `input` history groups (including
 *    `reasoning.summary`, `encrypted_content`, `content`, `output`, and `arguments`),
 *    preserving the latest prompt and multimodal parts, with a final fallback shrink pass.
 */
export function fitResponsesBodyToContextWindow(
  body: Record<string, unknown>,
  contextWindow: number,
): Record<string, unknown> | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  // Code/JSON tool schemas and dense TypeScript/JS lines tokenize densely (~3 chars/token);
  // match chat-completions & messages by targeting 65% of context for input.
  const inputBudgetTokens = Math.max(2_048, Math.floor(contextWindow * 0.65));
  const inputBudgetChars = inputBudgetTokens * 3;
  if (estimateJsonBudgetChars(body) <= inputBudgetChars) return undefined;

  let next: Record<string, unknown> = { ...body };

  // 1. Prune oversized `tools` array incrementally (core coding tools first, then compact custom tools).
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const toolsBudgetChars = Math.floor(inputBudgetChars * 0.3);
    const toolsJsonLen = estimateJsonBudgetChars(next.tools);
    if (toolsJsonLen > toolsBudgetChars) {
      const toolNameOf = (tool: unknown): string =>
        isRecord(tool) && typeof tool.name === "string" ? tool.name : "";
      const compactTool = (tool: unknown): unknown => {
        if (!isRecord(tool)) return tool;
        const description =
          typeof tool.description === "string" && tool.description.length > 200
            ? `${tool.description.slice(0, 197)}...`
            : tool.description;
        return description === tool.description ? tool : { ...tool, description };
      };
      next = {
        ...next,
        tools: pruneToolsIncrementally(next.tools, toolsBudgetChars, toolNameOf, compactTool),
      };
    }
  }

  // 2. Cap oversized `instructions` if the body is still over budget.
  if (
    estimateJsonBudgetChars(next) > inputBudgetChars &&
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

  // 3a. If still over budget and `input` is a string, trim it directly to remaining budget.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && typeof next.input === "string") {
    const baseWithoutInput = estimateJsonBudgetChars({ ...next, input: "" });
    const remainingChars = Math.max(256, inputBudgetChars - baseWithoutInput);
    next = {
      ...next,
      input: truncateStringBudget(next.input, remainingChars),
    };
  }

  // 3b. If still over budget and `input` is an array, keep newest fitting atomic groups + latest prompt.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && Array.isArray(next.input)) {
    const baseWithoutInput = estimateJsonBudgetChars({ ...next, input: [] });
    const remainingChars = Math.max(2_048, inputBudgetChars - baseWithoutInput);
    const groups = groupAtomicResponsesInput(next.input);
    const keptGroups: Array<Array<unknown>> = [];
    let usedChars = 0;

    for (let index = groups.length - 1; index >= 0; index -= 1) {
      let group = groups[index]!;
      let groupLen = group.reduce<number>(
        (sum, item) => sum + estimateJsonBudgetChars(item) + 1,
        0,
      );
      if (keptGroups.length === 0 && groupLen > remainingChars) {
        const perItemBudget = Math.max(
          512,
          Math.floor((remainingChars - 256) / Math.max(1, group.length)),
        );
        group = group.map((item) => trimResponsesItemToBudget(item, perItemBudget));
        groupLen = group.reduce<number>((sum, item) => sum + estimateJsonBudgetChars(item) + 1, 0);
      }
      if (keptGroups.length === 0 || usedChars + groupLen <= remainingChars) {
        keptGroups.unshift(group);
        usedChars += groupLen;
      } else {
        break;
      }
    }
    const flattened = keptGroups.flat();
    // Never start kept history with an orphaned tool output whose tool call was trimmed.
    while (flattened.length > 1 && isResponsesToolOutputItem(flattened[0])) {
      flattened.shift();
    }
    next = { ...next, input: flattened };

    // 4. Fallback shrink pass if multi-field items or tight headers/tools still push over budget.
    if (estimateJsonBudgetChars(next) > inputBudgetChars) {
      const shrunk = [...flattened];
      while (
        shrunk.length > 1 &&
        isResponsesReasoningItem(shrunk[0]) &&
        estimateJsonBudgetChars({ ...next, input: shrunk }) > inputBudgetChars
      ) {
        shrunk.shift();
      }
      next = { ...next, input: shrunk };

      if (estimateJsonBudgetChars(next) > inputBudgetChars && shrunk.length > 0) {
        const tightRemaining = Math.max(
          512,
          inputBudgetChars - estimateJsonBudgetChars({ ...next, input: [] }),
        );
        const tightPerItemBudget = Math.max(
          256,
          Math.floor((tightRemaining - 128) / shrunk.length),
        );
        next = {
          ...next,
          input: shrunk.map((item) => trimResponsesItemToBudget(item, tightPerItemBudget)),
        };
      }

      if (
        estimateJsonBudgetChars(next) > inputBudgetChars &&
        typeof next.instructions === "string"
      ) {
        const tighterInstructionsBudget = Math.max(256, Math.floor(inputBudgetChars * 0.15));
        next = {
          ...next,
          instructions: truncateStringBudget(next.instructions, tighterInstructionsBudget),
        };
      }
    }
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
 * 3. Trim oldest atomic non-system `messages` groups (preserving system messages, keeping
 *    assistant `tool_calls` + `role: "tool"` replies atomic, and preserving multimodal image parts)
 */
export function fitChatCompletionsBodyToContextWindow(
  body: Record<string, unknown>,
  contextWindow: number,
): Record<string, unknown> | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  // Code/JSON tool schemas tokenize densely (~3 chars/token); target 65% of context for input.
  const inputBudgetTokens = Math.max(2_048, Math.floor(contextWindow * 0.65));
  const inputBudgetChars = inputBudgetTokens * 3;
  if (estimateJsonBudgetChars(body) <= inputBudgetChars) return undefined;

  let next: Record<string, unknown> = { ...body };

  // 1. Prune oversized `tools` array incrementally (core coding tools first, then compact custom tools).
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const toolsBudgetChars = Math.floor(inputBudgetChars * 0.25);
    const toolsJsonLen = estimateJsonBudgetChars(next.tools);
    if (toolsJsonLen > toolsBudgetChars) {
      const toolNameOf = (tool: unknown): string => {
        if (!isRecord(tool)) return "";
        if (typeof tool.name === "string") return tool.name;
        if (isRecord(tool.function) && typeof tool.function.name === "string") {
          return tool.function.name;
        }
        return "";
      };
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
      next = {
        ...next,
        tools: pruneToolsIncrementally(next.tools, toolsBudgetChars, toolNameOf, compactTool),
      };
    }
  }

  // 2. Cap TOTAL system/developer messages collectively (never 25% each) if still over budget.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && Array.isArray(next.messages)) {
    let remainingSystemChars = Math.max(1_024, Math.floor(inputBudgetChars * 0.25));
    next = {
      ...next,
      messages: next.messages.map((msg) => {
        if (!isRecord(msg)) return msg;
        if (msg.role === "system" || msg.role === "developer") {
          const budgetForThis = Math.max(256, remainingSystemChars);
          const trimmed = truncateContentPreservingMultimodal(msg.content, budgetForThis);
          const used = estimateJsonBudgetChars(trimmed);
          remainingSystemChars = Math.max(0, remainingSystemChars - used);
          return trimmed === msg.content ? msg : { ...msg, content: trimmed };
        }
        return msg;
      }),
    };
  }

  // 3. Trim oldest atomic non-system message groups while preserving system messages + tool-call pairs + multimodal parts.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && Array.isArray(next.messages)) {
    const systemMsgs: unknown[] = [];
    const nonSystemMsgs: unknown[] = [];
    for (const msg of next.messages) {
      if (isRecord(msg) && (msg.role === "system" || msg.role === "developer")) {
        systemMsgs.push(msg);
      } else {
        nonSystemMsgs.push(msg);
      }
    }
    const baseWithoutNonSystem = estimateJsonBudgetChars({ ...next, messages: systemMsgs });
    const remainingChars = Math.max(2_048, inputBudgetChars - baseWithoutNonSystem);
    const groups = groupAtomicChatMessages(nonSystemMsgs);
    const keptGroups: Array<Array<unknown>> = [];
    let usedChars = 0;

    for (let index = groups.length - 1; index >= 0; index -= 1) {
      let group = groups[index]!;
      let groupLen = group.reduce<number>(
        (sum, item) => sum + estimateJsonBudgetChars(item) + 1,
        0,
      );
      if (keptGroups.length === 0 && groupLen > remainingChars) {
        const perMsgBudget = Math.max(
          1_024,
          Math.floor((remainingChars - 256) / Math.max(1, group.length)),
        );
        group = group.map((item) => {
          if (!isRecord(item)) return item;
          let updated: Record<string, unknown> = item;
          if (updated.content !== undefined) {
            updated = {
              ...updated,
              content: truncateContentPreservingMultimodal(updated.content, perMsgBudget),
            };
          }
          if (Array.isArray(updated.tool_calls)) {
            const nextCalls = truncateChatToolCalls(updated.tool_calls, perMsgBudget);
            if (nextCalls !== updated.tool_calls) {
              updated = { ...updated, tool_calls: nextCalls };
            }
          }
          if (
            isRecord(updated.function_call) &&
            typeof updated.function_call.arguments === "string" &&
            updated.function_call.arguments.length > perMsgBudget
          ) {
            updated = {
              ...updated,
              function_call: {
                ...updated.function_call,
                arguments: truncateJsonArgumentsBudget(
                  updated.function_call.arguments,
                  perMsgBudget,
                ),
              },
            };
          }
          return updated;
        });
        groupLen = group.reduce<number>((sum, item) => sum + estimateJsonBudgetChars(item) + 1, 0);
      }
      if (keptGroups.length === 0 || usedChars + groupLen <= remainingChars) {
        keptGroups.unshift(group);
        usedChars += groupLen;
      } else {
        break;
      }
    }
    const kept = keptGroups.flat();
    // Never leave an orphaned leading `role: "tool"` reply without its preceding assistant tool_calls.
    while (kept.length > 1 && isToolReplyMessage(kept[0])) {
      kept.shift();
    }
    next = { ...next, messages: [...systemMsgs, ...kept] };
  }

  return next;
}

function isAnthropicToolUseMessage(msg: unknown): boolean {
  if (!isRecord(msg) || msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
  return msg.content.some((part) => isRecord(part) && part.type === "tool_use");
}

function isAnthropicToolResultMessage(msg: unknown): boolean {
  if (!isRecord(msg) || msg.role !== "user" || !Array.isArray(msg.content)) return false;
  return msg.content.some((part) => isRecord(part) && part.type === "tool_result");
}

/**
 * Groups Anthropic `/v1/messages` turns so an assistant `tool_use` turn and its immediately
 * following user `tool_result` turn remain atomic during context-window trimming.
 */
function groupAtomicAnthropicMessages(messages: ReadonlyArray<unknown>): Array<Array<unknown>> {
  const groups: Array<Array<unknown>> = [];
  let index = 0;
  while (index < messages.length) {
    const current = messages[index]!;
    if (isAnthropicToolUseMessage(current)) {
      const group: Array<unknown> = [current];
      index += 1;
      while (index < messages.length && isAnthropicToolResultMessage(messages[index])) {
        group.push(messages[index]!);
        index += 1;
      }
      groups.push(group);
    } else {
      groups.push([current]);
      index += 1;
    }
  }
  return groups;
}

function truncateAnthropicContent(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") {
    return truncateStringBudget(content, maxChars);
  }
  if (!Array.isArray(content)) return content;
  const perBlockBudget = Math.max(256, Math.floor(maxChars / Math.max(1, content.length)));
  let changed = false;
  const mapped = content.map((part) => {
    if (!isRecord(part) || isMultimodalContentPart(part)) return part;
    if (part.type === "tool_result" && part.content !== undefined) {
      const trimmed = truncateContentPreservingMultimodal(part.content, perBlockBudget);
      if (trimmed !== part.content) {
        changed = true;
        return { ...part, content: trimmed };
      }
    }
    if (part.type === "tool_use" && isRecord(part.input)) {
      if (estimateJsonBudgetChars(part.input) > perBlockBudget) {
        changed = true;
        return {
          ...part,
          input: {
            truncated: truncateStringBudget(JSON.stringify(part.input), perBlockBudget),
          },
        };
      }
    }
    return part;
  });
  return truncateContentPreservingMultimodal(changed ? mapped : content, maxChars);
}

/**
 * Fits an Anthropic `/v1/messages` request body inside a local model's context window.
 * Preserves base64 image/document blocks and atomic `tool_use`/`tool_result` pairs.
 */
export function fitMessagesBodyToContextWindow(
  body: Record<string, unknown>,
  contextWindow: number,
): Record<string, unknown> | undefined {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  const inputBudgetTokens = Math.max(2_048, Math.floor(contextWindow * 0.65));
  const inputBudgetChars = inputBudgetTokens * 3;
  if (estimateJsonBudgetChars(body) <= inputBudgetChars) return undefined;

  let next: Record<string, unknown> = { ...body };

  // 1. Prune oversized `tools` incrementally (core tools first, then compact custom tools).
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    const toolsBudgetChars = Math.floor(inputBudgetChars * 0.25);
    if (estimateJsonBudgetChars(next.tools) > toolsBudgetChars) {
      const toolNameOf = (tool: unknown): string =>
        isRecord(tool) && typeof tool.name === "string" ? tool.name : "";
      const compactTool = (tool: unknown): unknown => {
        if (!isRecord(tool)) return tool;
        if (typeof tool.description === "string" && tool.description.length > 200) {
          return { ...tool, description: `${tool.description.slice(0, 197)}...` };
        }
        return tool;
      };
      next = {
        ...next,
        tools: pruneToolsIncrementally(next.tools, toolsBudgetChars, toolNameOf, compactTool),
      };
    }
  }

  // 2. Cap top-level `system` (string or block array) collectively.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && next.system !== undefined) {
    const systemBudgetChars = Math.max(1_024, Math.floor(inputBudgetChars * 0.25));
    const trimmedSystem = truncateContentPreservingMultimodal(next.system, systemBudgetChars);
    if (trimmedSystem !== next.system) {
      next = { ...next, system: trimmedSystem };
    }
  }

  // 3. Trim oldest atomic message groups while preserving tool_use/tool_result pairs & images.
  if (estimateJsonBudgetChars(next) > inputBudgetChars && Array.isArray(next.messages)) {
    const baseWithoutMessages = estimateJsonBudgetChars({ ...next, messages: [] });
    const remainingChars = Math.max(2_048, inputBudgetChars - baseWithoutMessages);
    const groups = groupAtomicAnthropicMessages(next.messages);
    const keptGroups: Array<Array<unknown>> = [];
    let usedChars = 0;

    for (let index = groups.length - 1; index >= 0; index -= 1) {
      let group = groups[index]!;
      let groupLen = group.reduce<number>(
        (sum, item) => sum + estimateJsonBudgetChars(item) + 1,
        0,
      );
      if (keptGroups.length === 0 && groupLen > remainingChars) {
        const perMsgBudget = Math.max(
          1_024,
          Math.floor((remainingChars - 256) / Math.max(1, group.length)),
        );
        group = group.map((item) => {
          if (!isRecord(item) || item.content === undefined) return item;
          return {
            ...item,
            content: truncateAnthropicContent(item.content, perMsgBudget),
          };
        });
        groupLen = group.reduce<number>((sum, item) => sum + estimateJsonBudgetChars(item) + 1, 0);
      }
      if (keptGroups.length === 0 || usedChars + groupLen <= remainingChars) {
        keptGroups.unshift(group);
        usedChars += groupLen;
      } else {
        break;
      }
    }
    const kept = keptGroups.flat();
    while (kept.length > 1 && isAnthropicToolResultMessage(kept[0])) {
      kept.shift();
    }
    next = { ...next, messages: kept };
  }

  return next;
}

/**
 * Translates an OpenAI `/v1/responses` request body to an OpenAI `/v1/chat/completions` body
 * so clients targeting `/v1/responses` seamlessly work on local servers that only implement
 * `/v1/chat/completions`.
 */
function toChatImageUrlPart(part: unknown): Record<string, unknown> | undefined {
  if (!isRecord(part)) return undefined;
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  if (type === "image_url" || type === "input_image") {
    const url =
      typeof part.image_url === "string"
        ? part.image_url
        : isRecord(part.image_url) && typeof part.image_url.url === "string"
          ? part.image_url.url
          : undefined;
    if (url !== undefined && url.trim() !== "") {
      return { type: "image_url", image_url: { url } };
    }
  }
  if (type === "image") {
    if (typeof part.data === "string" && part.data.trim() !== "") {
      const mimeType =
        typeof part.mimeType === "string" && part.mimeType.trim() !== ""
          ? part.mimeType.trim()
          : typeof part.mime_type === "string" && part.mime_type.trim() !== ""
            ? part.mime_type.trim()
            : "image/png";
      const url = part.data.startsWith("data:")
        ? part.data
        : `data:${mimeType};base64,${part.data}`;
      return { type: "image_url", image_url: { url } };
    }
    if (isRecord(part.source) && typeof part.source.data === "string") {
      const mimeType =
        typeof part.source.media_type === "string" && part.source.media_type.trim() !== ""
          ? part.source.media_type.trim()
          : "image/png";
      return {
        type: "image_url",
        image_url: { url: `data:${mimeType};base64,${part.source.data}` },
      };
    }
  }
  return undefined;
}

/**
 * Separates multimodal image parts from a tool output payload (array of text/image blocks) so
 * `role: "tool"` messages stay pure text strings while extracted images can be hoisted into a
 * schema-valid follow-up `role: "user"` message (required by Ollama `/v1/chat/completions`).
 */
function splitToolContentAndImages(content: unknown): {
  readonly text: string;
  readonly images: ReadonlyArray<Record<string, unknown>>;
} {
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: JSON.stringify(content ?? ""), images: [] };
  }
  const textParts: Array<string> = [];
  const images: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (typeof part === "string") {
      if (part.length > 0) textParts.push(part);
      continue;
    }
    const imagePart = toChatImageUrlPart(part);
    if (imagePart !== undefined) {
      images.push(imagePart);
      continue;
    }
    if (isRecord(part) && typeof part.text === "string") {
      if (part.text.length > 0) textParts.push(part.text);
      continue;
    }
    textParts.push(JSON.stringify(part));
  }
  return {
    text: textParts.length > 0 ? textParts.join("\n") : images.length > 0 ? "[Image returned]" : "",
    images,
  };
}

/**
 * Hoists `image_url` / `input_image` / `image` parts out of `role: "tool"` messages into a
 * follow-up `role: "user"` message emitted immediately after each contiguous run of `role: "tool"`
 * replies. Ollama's OpenAI-compatible `/v1/chat/completions` endpoint ignores or rejects images
 * inside `role: "tool"` messages, so hoisting ensures local vision models actually see screenshots
 * returned by MCP tools like `halo_screenshot` and `halo_zoom`.
 *
 * Returns `undefined` when no tool message contains image parts.
 */
export function hoistToolImagesForChatCompletions(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  let changed = false;
  const nextMessages: Array<unknown> = [];
  let pendingImages: Array<Record<string, unknown>> = [];

  const flushPendingImages = () => {
    if (pendingImages.length === 0) return;
    nextMessages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Attached screenshot image(s) returned by the tool result above.]",
        },
        ...pendingImages,
      ],
    });
    pendingImages = [];
  };

  for (const msg of body.messages) {
    if (isToolReplyMessage(msg) && isRecord(msg) && Array.isArray(msg.content)) {
      const { text, images } = splitToolContentAndImages(msg.content);
      if (images.length > 0) {
        changed = true;
        pendingImages.push(...images);
        nextMessages.push({ ...msg, content: text });
        continue;
      }
    }
    if (!isToolReplyMessage(msg)) {
      flushPendingImages();
    }
    nextMessages.push(msg);
  }
  flushPendingImages();

  if (!changed) return undefined;
  return { ...body, messages: nextMessages };
}

export function translateResponsesRequestToChatCompletions(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  if (typeof body.instructions === "string" && body.instructions.trim() !== "") {
    messages.push({ role: "system", content: body.instructions });
  }

  const mapContentPart = (part: unknown): unknown => {
    if (typeof part === "string") return { type: "text", text: part };
    if (!isRecord(part)) return part;
    const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
    if (
      (type === "input_text" || type === "output_text" || type === "text") &&
      typeof part.text === "string"
    ) {
      return { type: "text", text: part.text };
    }
    const imagePart = toChatImageUrlPart(part);
    if (imagePart !== undefined) {
      return imagePart;
    }
    return part;
  };

  const mapContent = (content: unknown): unknown => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    if (
      content.every(
        (part) =>
          isRecord(part) &&
          (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
          typeof part.text === "string",
      )
    ) {
      return content.map((part) => (part as { readonly text: string }).text).join("\n");
    }
    return content.map(mapContentPart);
  };

  if (typeof body.input === "string") {
    messages.push({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    let pendingToolCalls: Array<Record<string, unknown>> = [];
    let pendingToolImages: Array<Record<string, unknown>> = [];
    const flushToolCalls = () => {
      if (pendingToolCalls.length > 0) {
        messages.push({ role: "assistant", content: null, tool_calls: pendingToolCalls });
        pendingToolCalls = [];
      }
    };
    const flushToolImages = () => {
      if (pendingToolImages.length > 0) {
        messages.push({
          role: "user",
          content: [
            {
              type: "text",
              text: "[Attached screenshot image(s) returned by the tool result above.]",
            },
            ...pendingToolImages,
          ],
        });
        pendingToolImages = [];
      }
    };

    for (const item of body.input) {
      if (typeof item === "string") {
        flushToolCalls();
        flushToolImages();
        messages.push({ role: "user", content: item });
        continue;
      }
      if (!isRecord(item)) continue;
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        flushToolImages();
        const callId =
          typeof item.call_id === "string" && item.call_id !== ""
            ? item.call_id
            : typeof item.id === "string" && item.id !== ""
              ? item.id
              : `call_${pendingToolCalls.length}`;
        const name = typeof item.name === "string" ? item.name : "";
        const args =
          typeof item.arguments === "string"
            ? item.arguments
            : JSON.stringify(item.arguments ?? {});
        pendingToolCalls.push({
          id: callId,
          type: "function",
          function: { name, arguments: args },
        });
        continue;
      }
      flushToolCalls();
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        const { text, images } = splitToolContentAndImages(item.output);
        if (images.length > 0) {
          pendingToolImages.push(...images);
        }
        messages.push({ role: "tool", tool_call_id: callId, content: text });
        continue;
      }
      flushToolImages();
      const roleRaw = typeof item.role === "string" ? item.role : undefined;
      if (roleRaw !== undefined) {
        const role = roleRaw === "developer" ? "system" : roleRaw;
        messages.push({ role, content: mapContent(item.content) });
      }
    }
    flushToolCalls();
    flushToolImages();
  }

  const chatBody: Record<string, unknown> = {
    model: body.model,
    messages,
    stream: body.stream === true,
  };
  if (body.stream === true) {
    chatBody.stream_options = { include_usage: true };
  }
  if (typeof body.max_output_tokens === "number") {
    chatBody.max_tokens = body.max_output_tokens;
  } else if (typeof body.max_tokens === "number") {
    chatBody.max_tokens = body.max_tokens;
  }
  if (typeof body.temperature === "number") chatBody.temperature = body.temperature;
  if (typeof body.top_p === "number") chatBody.top_p = body.top_p;
  if (body.stop !== undefined) chatBody.stop = body.stop;
  if (body.tool_choice !== undefined) {
    if (
      isRecord(body.tool_choice) &&
      body.tool_choice.type === "function" &&
      typeof body.tool_choice.name === "string" &&
      !isRecord(body.tool_choice.function)
    ) {
      chatBody.tool_choice = {
        type: "function",
        function: { name: body.tool_choice.name },
      };
    } else {
      chatBody.tool_choice = body.tool_choice;
    }
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const mappedTools: Array<Record<string, unknown>> = [];
    for (const tool of body.tools) {
      if (!isRecord(tool)) continue;
      if (tool.type === "function" && isRecord(tool.function)) {
        mappedTools.push(tool);
      } else if (typeof tool.name === "string") {
        mappedTools.push({
          type: "function",
          function: {
            name: tool.name,
            ...(typeof tool.description === "string" ? { description: tool.description } : {}),
            ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
          },
        });
      }
    }
    if (mappedTools.length > 0) {
      chatBody.tools = mappedTools;
    }
  }
  return chatBody;
}

function extractUpstreamError(
  errorValue: unknown,
  fallbackMessage: string,
): { readonly code: string; readonly message: string } | null {
  if (errorValue === undefined || errorValue === null) return null;
  if (typeof errorValue === "string") {
    const trimmed = errorValue.trim();
    return {
      code: "upstream_error",
      message: trimmed !== "" ? trimmed : fallbackMessage,
    };
  }
  if (isRecord(errorValue)) {
    const message =
      typeof errorValue.message === "string" && errorValue.message.trim() !== ""
        ? errorValue.message.trim()
        : fallbackMessage;
    const code =
      typeof errorValue.code === "string" && errorValue.code.trim() !== ""
        ? errorValue.code.trim()
        : typeof errorValue.type === "string" && errorValue.type.trim() !== ""
          ? errorValue.type.trim()
          : "upstream_error";
    return { code, message };
  }
  return { code: "upstream_error", message: fallbackMessage };
}

/**
 * Resolves a safe `options.num_ctx` override for Ollama native `/api/chat` when a stock Ollama
 * model omits `servedContextWindow` (without `options.num_ctx`, Ollama's `/v1/*` OpenAI endpoints
 * default to 4,096 tokens on GPUs / Apple Silicon under 24 GiB VRAM, breaking Codex/agent turns).
 */
export function resolveOllamaTargetNumCtx(
  model: InferenceServerModel | undefined,
  server: InferenceServerSnapshot | undefined,
): number | undefined {
  if (server === undefined) return undefined;
  if (server.engine?.trim().toLowerCase() !== "ollama") return undefined;
  if (
    model?.servedContextWindow !== undefined &&
    Number.isFinite(model.servedContextWindow) &&
    model.servedContextWindow > 0
  ) {
    return undefined;
  }
  const defaultTarget =
    model?.sizeBytes !== undefined && model.sizeBytes >= 8_000_000_000
      ? 8_192
      : model?.sizeBytes !== undefined && model.sizeBytes >= 4_500_000_000
        ? 16_384
        : 32_768;
  if (
    model?.trainedContextWindow !== undefined &&
    Number.isFinite(model.trainedContextWindow) &&
    model.trainedContextWindow > 0
  ) {
    const capped = Math.min(Math.floor(model.trainedContextWindow), defaultTarget);
    return capped > 4_096 ? capped : undefined;
  }
  return model?.sizeBytes !== undefined && model.sizeBytes >= 8_000_000_000 ? 8_192 : 16_384;
}

/**
 * Translates an OpenAI `/v1/chat/completions` request body into Ollama's native `/api/chat` body
 * with explicit `options.num_ctx` so Ollama allocates the target context window instead of 4,096.
 */
export function translateChatCompletionsToOllamaNativeChat(
  chatBody: Record<string, unknown>,
  numCtx: number,
): Record<string, unknown> {
  const rawMessages = Array.isArray(chatBody.messages) ? chatBody.messages : [];
  const toolNameByCallId = new Map<string, string>();
  const messages: Array<Record<string, unknown>> = [];

  for (const raw of rawMessages) {
    if (!isRecord(raw)) continue;
    const roleRaw = typeof raw.role === "string" ? raw.role : "user";
    const role = roleRaw === "developer" ? "system" : roleRaw;

    const textParts: Array<string> = [];
    const images: Array<string> = [];
    if (typeof raw.content === "string") {
      textParts.push(raw.content);
    } else if (Array.isArray(raw.content)) {
      for (const part of raw.content) {
        if (typeof part === "string") {
          textParts.push(part);
          continue;
        }
        if (!isRecord(part)) continue;
        if (typeof part.text === "string") {
          textParts.push(part.text);
          continue;
        }
        const imagePart = toChatImageUrlPart(part);
        const imageUrl =
          imagePart !== undefined &&
          isRecord(imagePart.image_url) &&
          typeof imagePart.image_url.url === "string"
            ? imagePart.image_url.url
            : undefined;
        if (imageUrl !== undefined && imageUrl.startsWith("data:")) {
          const commaIdx = imageUrl.indexOf(",");
          if (commaIdx >= 0) {
            const base64 = imageUrl.slice(commaIdx + 1).trim();
            if (base64 !== "") images.push(base64);
          }
        }
      }
    }

    const mapped: Record<string, unknown> = {
      role,
      content: textParts.join("\n"),
    };
    if (images.length > 0) {
      mapped.images = images;
    }

    if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const call of raw.tool_calls) {
        if (!isRecord(call)) continue;
        const fn = isRecord(call.function) ? call.function : undefined;
        const name = typeof fn?.name === "string" ? fn.name : "";
        const callId = typeof call.id === "string" ? call.id : "";
        if (callId !== "" && name !== "") {
          toolNameByCallId.set(callId, name);
        }
        let parsedArgs: unknown = {};
        if (typeof fn?.arguments === "string") {
          const trimmed = fn.arguments.trim();
          if (trimmed !== "") {
            try {
              parsedArgs = JSON.parse(trimmed);
            } catch {
              parsedArgs = { raw: fn.arguments };
            }
          }
        } else if (isRecord(fn?.arguments)) {
          parsedArgs = fn.arguments;
        }
        toolCalls.push({
          ...(callId !== "" ? { id: callId } : {}),
          function: {
            name,
            arguments: isRecord(parsedArgs) ? parsedArgs : { value: parsedArgs },
          },
        });
      }
      if (toolCalls.length > 0) {
        mapped.tool_calls = toolCalls;
      }
    }

    if (role === "tool") {
      const callId = typeof raw.tool_call_id === "string" ? raw.tool_call_id : "";
      const resolvedName =
        typeof raw.name === "string" && raw.name !== ""
          ? raw.name
          : callId !== ""
            ? toolNameByCallId.get(callId)
            : undefined;
      if (resolvedName !== undefined) {
        mapped.tool_name = resolvedName;
      }
    }

    messages.push(mapped);
  }

  const options: Record<string, unknown> = { num_ctx: Math.max(4_096, Math.floor(numCtx)) };
  if (typeof chatBody.temperature === "number" && Number.isFinite(chatBody.temperature)) {
    options.temperature = chatBody.temperature;
  }
  if (typeof chatBody.top_p === "number" && Number.isFinite(chatBody.top_p)) {
    options.top_p = chatBody.top_p;
  }
  if (typeof chatBody.max_tokens === "number" && Number.isFinite(chatBody.max_tokens)) {
    options.num_predict = Math.max(1, Math.floor(chatBody.max_tokens));
  }
  if (chatBody.stop !== undefined) {
    options.stop = chatBody.stop;
  }

  const nativeBody: Record<string, unknown> = {
    model: chatBody.model,
    messages,
    stream: chatBody.stream === true,
    options,
  };
  const toolsDisabled = chatBody.tool_choice === "none";
  if (!toolsDisabled && Array.isArray(chatBody.tools) && chatBody.tools.length > 0) {
    nativeBody.tools = chatBody.tools;
  }
  if (isRecord(chatBody.response_format)) {
    if (chatBody.response_format.type === "json_object") {
      nativeBody.format = "json";
    } else if (
      chatBody.response_format.type === "json_schema" &&
      isRecord(chatBody.response_format.json_schema) &&
      isRecord(chatBody.response_format.json_schema.schema)
    ) {
      nativeBody.format = chatBody.response_format.json_schema.schema;
    }
  }
  return nativeBody;
}

function normalizeOllamaToolCalls(
  rawToolCalls: unknown,
  nextIndexRef: { current: number },
  idPrefix: string,
): Array<Record<string, unknown>> {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  const mapped: Array<Record<string, unknown>> = [];
  for (const raw of rawToolCalls) {
    if (!isRecord(raw)) continue;
    const fn = isRecord(raw.function) ? raw.function : undefined;
    const name = typeof fn?.name === "string" ? fn.name.trim() : "";
    if (name === "") continue;
    const argsRaw = fn?.arguments;
    const argsString = typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw ?? {});
    const index = nextIndexRef.current;
    nextIndexRef.current += 1;
    const callId =
      typeof raw.id === "string" && raw.id.trim() !== ""
        ? raw.id.trim()
        : `call_${idPrefix}_${index}`;
    mapped.push({
      index,
      id: callId,
      type: "function",
      function: {
        name,
        arguments: argsString,
      },
    });
  }
  return mapped;
}

/**
 * Translates a non-streaming Ollama `/api/chat` JSON response into an OpenAI `/v1/chat/completions`
 * response object so downstream clients and Responses translation stay identical.
 */
export function translateOllamaNativeChatRawResponseToChatCompletions(
  rawText: string,
  fallbackModel: string,
  responseId: string,
  createdEpochSec = 0,
): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = decodeJsonUnknown(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.error === "string" && parsed.error.trim() !== "") {
    return {
      error: {
        message: parsed.error.trim(),
        type: "server_error",
        code: "upstream_error",
      },
    };
  }
  const model =
    typeof parsed.model === "string" && parsed.model.trim() !== "" ? parsed.model : fallbackModel;
  const message = isRecord(parsed.message) ? parsed.message : {};
  const content = typeof message.content === "string" ? message.content : "";
  const reasoning = typeof message.thinking === "string" ? message.thinking : undefined;
  const indexRef = { current: 0 };
  const toolCalls = normalizeOllamaToolCalls(message.tool_calls, indexRef, responseId.slice(-8));
  const promptTokens =
    typeof parsed.prompt_eval_count === "number" && Number.isFinite(parsed.prompt_eval_count)
      ? Math.max(0, Math.floor(parsed.prompt_eval_count))
      : 0;
  const completionTokens =
    typeof parsed.eval_count === "number" && Number.isFinite(parsed.eval_count)
      ? Math.max(0, Math.floor(parsed.eval_count))
      : 0;
  const finishReason =
    toolCalls.length > 0 ? "tool_calls" : parsed.done_reason === "length" ? "length" : "stop";
  return {
    id: `chatcmpl_${responseId.replace(/^resp_/, "")}`,
    object: "chat.completion",
    created: createdEpochSec,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(reasoning !== undefined && reasoning !== "" ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/**
 * Translates an Ollama `/api/chat` NDJSON stream into standard OpenAI `/v1/chat/completions` SSE
 * chunks so metering, watchdogs, Chat Completions callers, and Responses translation all work uniformly.
 */
export function makeOllamaNativeChatToChatCompletionsStreamTranslator(
  responseId: string,
  fallbackModel: string,
  createdEpochSec = 0,
): {
  readonly push: (chunk: Uint8Array) => Uint8Array;
  readonly flush: () => Uint8Array;
} {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const chatId = `chatcmpl_${responseId.replace(/^resp_/, "")}`;
  const created = createdEpochSec;
  const idSuffix = responseId.replace(/[^a-zA-Z0-9]/g, "").slice(-8) || "0";
  const toolIndexRef = { current: 0 };
  let buffer = "";
  let emittedDone = false;
  let emittedRole = false;
  let sawToolCalls = false;
  let resolvedModel = fallbackModel;

  const formatSse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

  const processLine = (line: string, out: Array<string>) => {
    if (emittedDone) return;
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = decodeJsonUnknown(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (typeof parsed.error === "string" && parsed.error.trim() !== "") {
      out.push(
        formatSse({
          error: {
            message: parsed.error.trim(),
            type: "server_error",
            code: "upstream_error",
          },
        }),
      );
      emittedDone = true;
      out.push("data: [DONE]\n\n");
      return;
    }
    if (typeof parsed.model === "string" && parsed.model.trim() !== "") {
      resolvedModel = parsed.model.trim();
    }
    const message = isRecord(parsed.message) ? parsed.message : undefined;
    const content = typeof message?.content === "string" ? message.content : "";
    const thinking = typeof message?.thinking === "string" ? message.thinking : "";
    // Ollama's terminal `done: true` chunk can repeat accumulated `tool_calls` that were already
    // emitted on an earlier chunk; suppress duplicate emission on `done: true`.
    const toolCalls =
      parsed.done === true && sawToolCalls
        ? []
        : normalizeOllamaToolCalls(message?.tool_calls, toolIndexRef, idSuffix);
    if (toolCalls.length > 0) {
      sawToolCalls = true;
    }

    if (content !== "" || thinking !== "" || toolCalls.length > 0) {
      const delta: Record<string, unknown> = {};
      if (!emittedRole) {
        delta.role = "assistant";
        emittedRole = true;
      }
      if (content !== "") delta.content = content;
      if (thinking !== "") delta.reasoning_content = thinking;
      if (toolCalls.length > 0) delta.tool_calls = toolCalls;
      out.push(
        formatSse({
          id: chatId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [{ index: 0, delta, finish_reason: null }],
        }),
      );
    }

    if (parsed.done === true && !emittedDone) {
      emittedDone = true;
      const promptTokens =
        typeof parsed.prompt_eval_count === "number" && Number.isFinite(parsed.prompt_eval_count)
          ? Math.max(0, Math.floor(parsed.prompt_eval_count))
          : 0;
      const completionTokens =
        typeof parsed.eval_count === "number" && Number.isFinite(parsed.eval_count)
          ? Math.max(0, Math.floor(parsed.eval_count))
          : 0;
      const finishReason = sawToolCalls
        ? "tool_calls"
        : parsed.done_reason === "length"
          ? "length"
          : "stop";
      out.push(
        formatSse({
          id: chatId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        }),
      );
      out.push("data: [DONE]\n\n");
    }
  };

  return {
    push(chunk: Uint8Array): Uint8Array {
      buffer += decoder.decode(chunk, { stream: true });
      const out: Array<string> = [];
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        processLine(buffer.slice(0, nl), out);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
      return out.length > 0 ? encoder.encode(out.join("")) : new Uint8Array(0);
    },
    flush(): Uint8Array {
      const out: Array<string> = [];
      const tail = `${buffer}${decoder.decode()}`;
      buffer = "";
      if (!emittedDone && tail.trim() !== "") {
        processLine(tail, out);
      }
      // Do NOT synthesize a successful `finish_reason` when upstream terminated before `done: true`,
      // so truncated streams/tool calls are never mistaken for complete replies.
      return out.length > 0 ? encoder.encode(out.join("")) : new Uint8Array(0);
    },
  };
}

/**
 * Translates a non-streaming OpenAI `/v1/chat/completions` JSON response into a `/v1/responses`
 * response object.
 */
export function translateChatCompletionsResponseToResponses(
  chatBody: Record<string, unknown>,
  fallbackModel: string,
): Record<string, unknown> {
  const rawId = typeof chatBody.id === "string" && chatBody.id !== "" ? chatBody.id : "translated";
  const responseId = rawId.startsWith("resp_") ? rawId : `resp_${rawId}`;
  const model =
    typeof chatBody.model === "string" && chatBody.model !== "" ? chatBody.model : fallbackModel;
  const upstreamError = extractUpstreamError(
    chatBody.error,
    "The model server returned an error in a bridged chat completion.",
  );
  if (upstreamError !== null) {
    return {
      id: responseId,
      object: "response",
      status: "failed",
      model,
      output: [],
      output_text: "",
      error: upstreamError,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
      },
    };
  }
  const choices = Array.isArray(chatBody.choices) ? chatBody.choices : [];
  const firstChoice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined;
  const message =
    firstChoice !== undefined && isRecord(firstChoice.message) ? firstChoice.message : undefined;
  const contentText = typeof message?.content === "string" ? message.content : "";
  const output: Array<Record<string, unknown>> = [];

  if (
    contentText !== "" ||
    !Array.isArray(message?.tool_calls) ||
    message.tool_calls.length === 0
  ) {
    output.push({
      type: "message",
      id: `msg_${rawId}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: contentText, annotations: [] }],
    });
  }
  if (Array.isArray(message?.tool_calls)) {
    for (const [idx, call] of message.tool_calls.entries()) {
      if (!isRecord(call)) continue;
      const fn = isRecord(call.function) ? call.function : undefined;
      const callId = typeof call.id === "string" && call.id !== "" ? call.id : `call_${idx}`;
      output.push({
        type: "function_call",
        id: `fc_${callId}`,
        call_id: callId,
        status: "completed",
        name: typeof fn?.name === "string" ? fn.name : "",
        arguments: typeof fn?.arguments === "string" ? fn.arguments : "{}",
      });
    }
  }

  const rawUsage = isRecord(chatBody.usage) ? chatBody.usage : undefined;
  const inputTokens = typeof rawUsage?.prompt_tokens === "number" ? rawUsage.prompt_tokens : 0;
  const outputTokens =
    typeof rawUsage?.completion_tokens === "number" ? rawUsage.completion_tokens : 0;
  const totalTokens =
    typeof rawUsage?.total_tokens === "number" ? rawUsage.total_tokens : inputTokens + outputTokens;

  return {
    id: responseId,
    object: "response",
    status: "completed",
    model,
    output,
    output_text: contentText,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
    },
  };
}

const FALLBACK_UPSTREAM_500_BODY = JSON.stringify({
  error: {
    type: "upstream_error",
    code: "upstream_500",
    message: "The model server returned HTTP 500 and its error body could not be read.",
  },
});

function encodeJsonUint8Array(value: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeJsonUnknown(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function translateChatCompletionsRawResponseToResponses(
  rawChatText: string,
  fallbackModel: string,
): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawChatText) as unknown;
    return isRecord(parsed)
      ? translateChatCompletionsResponseToResponses(parsed, fallbackModel)
      : null;
  } catch {
    return null;
  }
}

const MAX_BRIDGE_LINE_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Stateful streaming SSE translator that converts OpenAI `/v1/chat/completions` SSE chunks into
 * valid OpenAI `/v1/responses` SSE events (`response.created`, `response.output_text.delta`,
 * `response.function_call_arguments.delta`, and `response.completed` / `response.incomplete` /
 * `response.failed`).
 */
export function makeChatCompletionsToResponsesStreamTranslator(
  responseId: string,
  fallbackModel: string,
): {
  readonly push: (chunk: Uint8Array) => Uint8Array;
  readonly flush: () => Uint8Array;
} {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let started = false;
  let completed = false;
  let sawDone = false;
  let sawFinishReason = false;
  let sawParseError = false;
  let sawValidChunk = false;
  let sawNonEmptyNonSse = false;
  let model = fallbackModel;
  let accumulatedText = "";
  let messageAdded = false;
  let messageOutputIndex = -1;
  let nextOutputIndex = 0;
  const messageItemId = `msg_${responseId}`;
  const toolCalls = new Map<
    number,
    { id: string; itemId: string; name: string; arguments: string; outputIndex: number }
  >();
  let usage: { input_tokens: number; output_tokens: number; total_tokens: number } | undefined;

  const formatEvent = (event: string, payload: unknown): string =>
    `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

  const ensureStarted = (events: Array<string>) => {
    if (started) return;
    started = true;
    const baseResponse = { id: responseId, object: "response", status: "in_progress", model };
    events.push(
      formatEvent("response.created", { type: "response.created", response: baseResponse }),
    );
    events.push(
      formatEvent("response.in_progress", { type: "response.in_progress", response: baseResponse }),
    );
  };

  const finalizeOutputItems = (
    events: Array<string>,
    itemStatus: "completed" | "incomplete",
  ): Array<Record<string, unknown>> => {
    const output: Array<Record<string, unknown>> = [];
    if (messageAdded) {
      events.push(
        formatEvent("response.output_text.done", {
          type: "response.output_text.done",
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          text: accumulatedText,
        }),
      );
      const msgItem = {
        type: "message",
        id: messageItemId,
        status: itemStatus,
        role: "assistant",
        content: [{ type: "output_text", text: accumulatedText, annotations: [] }],
      };
      events.push(
        formatEvent("response.output_item.done", {
          type: "response.output_item.done",
          output_index: messageOutputIndex,
          item: msgItem,
        }),
      );
      output.push(msgItem);
    }
    const orderedCalls = [...toolCalls.entries()].toSorted((a, b) => a[0] - b[0]);
    for (const [, call] of orderedCalls) {
      events.push(
        formatEvent("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: call.itemId,
          output_index: call.outputIndex,
          arguments: call.arguments,
        }),
      );
      const fcItem = {
        type: "function_call",
        id: call.itemId,
        call_id: call.id,
        status: itemStatus,
        name: call.name,
        arguments: call.arguments,
      };
      events.push(
        formatEvent("response.output_item.done", {
          type: "response.output_item.done",
          output_index: call.outputIndex,
          item: fcItem,
        }),
      );
      output.push(fcItem);
    }
    return output;
  };

  const emitCompletion = (events: Array<string>) => {
    if (completed) return;
    completed = true;
    ensureStarted(events);
    const output = finalizeOutputItems(events, "completed");
    events.push(
      formatEvent("response.completed", {
        type: "response.completed",
        response: {
          id: responseId,
          object: "response",
          status: "completed",
          model,
          output,
          output_text: accumulatedText,
          ...(usage !== undefined ? { usage } : {}),
        },
      }),
    );
  };

  const emitIncomplete = (events: Array<string>, reason: string) => {
    if (completed) return;
    completed = true;
    ensureStarted(events);
    const output = finalizeOutputItems(events, "incomplete");
    events.push(
      formatEvent("response.incomplete", {
        type: "response.incomplete",
        response: {
          id: responseId,
          object: "response",
          status: "incomplete",
          incomplete_details: { reason },
          model,
          output,
          output_text: accumulatedText,
          ...(usage !== undefined ? { usage } : {}),
        },
      }),
    );
  };

  const emitFailure = (
    events: Array<string>,
    error: { readonly code: string; readonly message: string },
  ) => {
    if (completed) return;
    completed = true;
    ensureStarted(events);
    const output = finalizeOutputItems(events, "incomplete");
    events.push(
      formatEvent("response.failed", {
        type: "response.failed",
        response: {
          id: responseId,
          object: "response",
          status: "failed",
          error,
          model,
          output,
          output_text: accumulatedText,
          ...(usage !== undefined ? { usage } : {}),
        },
      }),
    );
  };

  const processLine = (line: string, events: Array<string>) => {
    if (completed) return;
    const trimmed = line.trim();
    if (trimmed === "") return;
    if (!trimmed.startsWith("data:")) {
      if (
        !trimmed.startsWith("event:") &&
        !trimmed.startsWith("id:") &&
        !trimmed.startsWith("retry:") &&
        !trimmed.startsWith(":")
      ) {
        sawNonEmptyNonSse = true;
      }
      return;
    }
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === "") return;
    if (dataStr === "[DONE]") {
      sawDone = true;
      if (sawParseError) {
        emitFailure(events, {
          code: "malformed_stream",
          message: "Upstream chat completion stream contained invalid JSON.",
        });
      } else {
        emitCompletion(events);
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      sawParseError = true;
      return;
    }
    if (!isRecord(parsed)) {
      sawParseError = true;
      return;
    }
    if (typeof parsed.model === "string" && parsed.model !== "") {
      model = parsed.model;
    }
    const upstreamError = extractUpstreamError(
      parsed.error,
      "Upstream model server returned an error in the stream.",
    );
    if (upstreamError !== null) {
      emitFailure(events, upstreamError);
      return;
    }
    sawValidChunk = true;
    if (isRecord(parsed.usage)) {
      const inputTokens =
        typeof parsed.usage.prompt_tokens === "number" ? parsed.usage.prompt_tokens : 0;
      const outputTokens =
        typeof parsed.usage.completion_tokens === "number" ? parsed.usage.completion_tokens : 0;
      usage = {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens:
          typeof parsed.usage.total_tokens === "number"
            ? parsed.usage.total_tokens
            : inputTokens + outputTokens,
      };
    }
    ensureStarted(events);
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const choice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined;
    if (typeof choice?.finish_reason === "string" && choice.finish_reason !== "") {
      if (choice.finish_reason === "error") {
        emitFailure(events, {
          code: "upstream_error",
          message: "Upstream chat completion stream ended with finish_reason=error.",
        });
        return;
      }
      sawFinishReason = true;
    }
    const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined;
    if (delta === undefined) return;

    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (!messageAdded) {
        messageAdded = true;
        messageOutputIndex = nextOutputIndex++;
        events.push(
          formatEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: messageOutputIndex,
            item: {
              type: "message",
              id: messageItemId,
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
        );
      }
      accumulatedText += delta.content;
      events.push(
        formatEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          delta: delta.content,
        }),
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isRecord(tc)) continue;
        const idx = typeof tc.index === "number" ? tc.index : 0;
        const fn = isRecord(tc.function) ? tc.function : undefined;
        let entry = toolCalls.get(idx);
        if (entry === undefined) {
          const callId = typeof tc.id === "string" && tc.id !== "" ? tc.id : `call_${idx}`;
          const outputIndex = nextOutputIndex++;
          entry = {
            id: callId,
            itemId: `fc_${callId}`,
            name: typeof fn?.name === "string" ? fn.name : "",
            arguments: "",
            outputIndex,
          };
          toolCalls.set(idx, entry);
          events.push(
            formatEvent("response.output_item.added", {
              type: "response.output_item.added",
              output_index: entry.outputIndex,
              item: {
                type: "function_call",
                id: entry.itemId,
                call_id: entry.id,
                status: "in_progress",
                name: entry.name,
                arguments: "",
              },
            }),
          );
        } else if (typeof fn?.name === "string" && fn.name !== "" && entry.name === "") {
          entry.name = fn.name;
        }
        if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
          entry.arguments += fn.arguments;
          events.push(
            formatEvent("response.function_call_arguments.delta", {
              type: "response.function_call_arguments.delta",
              item_id: entry.itemId,
              output_index: entry.outputIndex,
              delta: fn.arguments,
            }),
          );
        }
      }
    }
  };

  return {
    push: (chunk: Uint8Array) => {
      if (completed) return new Uint8Array(0);
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      const events: Array<string> = [];
      for (const line of lines) {
        processLine(line, events);
        if (completed) {
          buffer = "";
          break;
        }
      }
      if (!completed && buffer.length > MAX_BRIDGE_LINE_BUFFER_BYTES) {
        buffer = "";
        emitFailure(events, {
          code: "buffer_overflow",
          message: "Upstream chat completion stream exceeded the maximum line buffer size.",
        });
      }
      return events.length > 0 ? encoder.encode(events.join("")) : new Uint8Array(0);
    },
    flush: () => {
      if (completed) return new Uint8Array(0);
      buffer += decoder.decode();
      const events: Array<string> = [];
      if (buffer.trim() !== "") {
        processLine(buffer, events);
        buffer = "";
      }
      if (!completed) {
        if (sawParseError) {
          emitFailure(events, {
            code: "malformed_stream",
            message: "Upstream chat completion stream contained invalid JSON.",
          });
        } else if (!sawValidChunk && !sawDone && sawNonEmptyNonSse) {
          emitFailure(events, {
            code: "malformed_stream",
            message: "Upstream chat completion stream returned a non-SSE payload.",
          });
        } else if (started) {
          if (sawDone || sawFinishReason) {
            emitCompletion(events);
          } else {
            emitIncomplete(events, "stream_truncated");
          }
        }
      }
      return events.length > 0 ? encoder.encode(events.join("")) : new Uint8Array(0);
    },
  };
}

function encodePreparedBody(
  protocol: InferenceApiProtocol,
  parsed: Record<string, unknown>,
  raw: Uint8Array | undefined,
  promptEstimate: number,
  responsesContextWindow?: number,
  priorNamespaces?: NonNullable<ReturnType<typeof flattenNamespaceTools>>["names"],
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
    namespaces: priorNamespaces,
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
        parsed: nextBody,
        staticPrefix: inferenceStaticPrefix(protocol, nextBody),
        ...(fitted === undefined
          ? {}
          : {
              contextTokens: Math.ceil(estimateJsonBudgetChars(nextBody) / 4) + maxOutputTokens,
            }),
        body,
        namespaces: flat?.names ?? priorNamespaces,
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
  } else if (protocol === "messages" && responsesContextWindow !== undefined) {
    const fitted = fitMessagesBodyToContextWindow(parsed, responsesContextWindow);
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
            contextTokens: Math.ceil(estimateJsonBudgetChars(workingParsed) / 4) + maxOutputTokens,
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
      contextTokens: Math.ceil(estimateJsonBudgetChars(workingParsed) / 4) + maxOutputTokens,
      body: encoded,
    };
  }
  return { ...shape, body: raw ?? new TextEncoder().encode(JSON.stringify(workingParsed)) };
}

/** Model and stream flag for accounting, plus the body to send: OpenAI streams ask for usage. */
function prepareBody(protocol: InferenceApiProtocol, raw: Uint8Array) {
  // A cheap upper bound: about four bytes per token.
  const rawEstimate = Math.ceil(raw.length / 4);
  const unparsed = {
    model: "unknown",
    streaming: false,
    parsed: undefined as Record<string, unknown> | undefined,
    body: raw,
    staticPrefix: undefined,
    previousResponseId: undefined,
    contextTokens: rawEstimate,
    namespaces: undefined,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return unparsed;
  }
  if (!isRecord(parsed)) return unparsed;
  const promptEstimate = Math.ceil(estimateJsonBudgetChars(parsed) / 4);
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
>()("@alstead/server/inference/InferenceGateway") {}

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
    extraHeaders?: Readonly<Record<string, string>>,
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
    if (extraHeaders !== undefined) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        kept[key] = sanitizeHeaderValue(value);
      }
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
    let memoryGuardrailAction: InferenceAdmission.MemoryFitAction | undefined;
    const extraResponseHeaders: Record<string, string> = {};

    const activeRouter =
      Option.getOrUndefined(taskRouterOption) ?? sharedTaskRoutingRuntime?.router;
    const activeTelemetry =
      Option.getOrUndefined(telemetryOption) ?? sharedTaskRoutingRuntime?.telemetry;

    // Fetch single-flight cached memory & loaded-model residency once per turn so live routing,
    // resident-model cold-swap avoidance, and concrete-model memory guardrails are all active.
    let liveMemory: UnifiedMemoryTelemetry | undefined;
    let liveLoadedModels: ReadonlyArray<LoadedLocalModel> | undefined;
    if (prepared.parsed !== undefined && activeTelemetry !== undefined) {
      const snap = yield* activeTelemetry.getSnapshot().pipe(
        Effect.timeoutOption(Duration.millis(500)),
        Effect.map((opt) => (Option.isSome(opt) ? opt.value : undefined)),
        Effect.orElseSucceed(() => undefined),
      );
      if (snap !== undefined) {
        liveMemory = snap.memory;
        liveLoadedModels = snap.loadedModels;
      }
    }

    const sentinelInitiallyRequested =
      prepared.parsed !== undefined && isAutoJevModelId(prepared.model);
    let autoRoutingAttempted = false;
    let activePolicy: TaskRoutingPolicy = DEFAULT_TASK_ROUTING_POLICY;

    if (
      prepared.parsed !== undefined &&
      (activeRouter !== undefined || activeTelemetry !== undefined)
    ) {
      const policy =
        activeRouter !== undefined
          ? yield* activeRouter.getPolicy
          : yield* activeTelemetry!.getPolicy();
      activePolicy = policy;
      const sentinelRequested = sentinelInitiallyRequested;
      const shouldRoute = sentinelRequested
        ? policy.enabled
        : policy.enabled && policy.mode === "auto-jev";
      autoRoutingAttempted = shouldRoute;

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
            ...(liveMemory !== undefined
              ? { memory: liveMemory, unifiedRamGb: liveMemory.usedGb }
              : {}),
            ...(liveLoadedModels !== undefined ? { loadedModels: liveLoadedModels } : {}),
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
          if (/memory guardrail downgraded/i.test(receipt.reason)) {
            memoryGuardrailAction = "downgrade";
          } else if (/memory (?:guardrail )?warning/i.test(receipt.reason)) {
            memoryGuardrailAction = "warn";
          }
          if (!receipt.isLocal) {
            // NEVER forward a non-local cloud model ID (e.g. claude-opus-4-6) to a local server.
            if (sentinelRequested) {
              return HttpServerResponse.jsonUnsafe(
                {
                  error: {
                    type: "cloud_fallback_required",
                    code: "cloud_fallback_required",
                    message: `No ready local model server could fulfill this request; TaskModelRouter recommended cloud fallback "${receipt.selectedModel}" (${receipt.selectedEndpoint}).`,
                    fallback: {
                      model: receipt.selectedModel,
                      endpoint: receipt.selectedEndpoint,
                      lane: receipt.decidedLane,
                      receiptId: receipt.receiptId,
                    },
                  },
                },
                {
                  status: 503,
                  headers: {
                    ...responseHeaders({}, receipt),
                    "x-alstead-cloud-fallback-model": sanitizeHeaderValue(receipt.selectedModel),
                    "x-alstead-cloud-fallback-endpoint": sanitizeHeaderValue(
                      receipt.selectedEndpoint,
                    ),
                  },
                },
              );
            }
            // Caller passed a concrete local model ID: preserve it rather than forwarding a cloud model ID.
          } else {
            let canApplyModel = true;
            // Switch target server if a different registered, enabled, protocol-compatible server owns the routed lane model.
            if (
              receipt.selectedServerId !== undefined &&
              receipt.selectedServerId !== serverId &&
              prepared.previousResponseId === undefined &&
              Option.isSome(settingsOption)
            ) {
              const snapshotsForSwitch = Option.isSome(serverRegistryOption)
                ? yield* serverRegistryOption.value.current
                : [];
              const targetSnapshot = snapshotsForSwitch.find(
                (s) => s.id === receipt.selectedServerId,
              );
              const protocolCompatible =
                targetSnapshot === undefined ||
                targetSnapshot.apiProtocols === undefined ||
                targetSnapshot.apiProtocols.includes(protocol!);
              const currentSettings = yield* settingsOption.value.getSettings.pipe(
                Effect.orElseSucceed(() => undefined),
              );
              const targetConfig = currentSettings?.inferenceServers[receipt.selectedServerId];
              if (
                protocolCompatible &&
                targetConfig !== undefined &&
                targetConfig.enabled &&
                !("error" in parseBaseUrl(targetConfig.baseUrl))
              ) {
                effectiveServerId = receipt.selectedServerId;
                effectiveConfig = targetConfig;
              } else if (!protocolCompatible) {
                // Target server cannot serve this API protocol natively (e.g. /v1/responses on a chat-only server):
                // stay on the primary server and only adopt the routed model if the primary serves it.
                const primarySnapshot = snapshotsForSwitch.find((s) => s.id === serverId);
                canApplyModel =
                  primarySnapshot?.models.some(
                    (m) =>
                      receipt.selectedModel === m.id || receipt.selectedModel.endsWith(`/${m.id}`),
                  ) === true;
              }
            }
            if (
              canApplyModel &&
              receipt.selectedModel !== "" &&
              receipt.selectedModel !== "unassigned"
            ) {
              prepared = encodePreparedBody(
                protocol!,
                { ...prepared.parsed, model: receipt.selectedModel },
                undefined,
                Math.ceil(estimateJsonBudgetChars(prepared.parsed) / 4),
                undefined,
                prepared.namespaces,
              );
            }
          }
        }
      }
    }

    const registrySnapshots = Option.isSome(serverRegistryOption)
      ? yield* serverRegistryOption.value.current
      : [];

    // NEVER forward a literal Auto-JEV sentinel (e.g. "auto-jev") upstream when Auto-JEV routing
    // was active (e.g. target server rejected protocol switch or selectedModel was "unassigned").
    if (autoRoutingAttempted && prepared.parsed !== undefined && isAutoJevModelId(prepared.model)) {
      const targetSnapshot = registrySnapshots.find((s) => s.id === effectiveServerId);
      const residentOnTarget = liveLoadedModels?.find(
        (m) =>
          m.serverId === effectiveServerId &&
          (targetSnapshot === undefined ||
            targetSnapshot.models.length === 0 ||
            targetSnapshot.models.some((sm) => sm.id === m.modelId)),
      );
      const fallbackModelId =
        residentOnTarget?.modelId ??
        targetSnapshot?.models.find((m) => m.id.trim() !== "" && !isAutoJevModelId(m.id))?.id;
      if (fallbackModelId !== undefined) {
        prepared = encodePreparedBody(
          protocol!,
          { ...prepared.parsed, model: fallbackModelId },
          undefined,
          Math.ceil(estimateJsonBudgetChars(prepared.parsed) / 4),
          undefined,
          prepared.namespaces,
        );
      } else {
        return HttpServerResponse.jsonUnsafe(
          {
            error: {
              type: "no_compatible_local_model",
              code: "no_compatible_local_model",
              message: `Could not resolve auto-routing sentinel "${prepared.model}" to a compatible local model on server "${effectiveServerId}".`,
            },
          },
          {
            status: 503,
            headers: responseHeaders({}, routingReceipt),
          },
        );
      }
    }

    // Live pre-flight memory-fit guardrail on concrete local model requests (warn or downgrade).
    if (
      prepared.parsed !== undefined &&
      liveMemory !== undefined &&
      memoryGuardrailAction === undefined
    ) {
      const targetSnapshot = registrySnapshots.find((s) => s.id === effectiveServerId);
      const targetModel = targetSnapshot?.models.find(
        (m) => prepared.model === m.id || prepared.model.endsWith(`/${m.id}`),
      );
      if (targetModel !== undefined) {
        const alreadyResident =
          liveLoadedModels?.some(
            (m) =>
              m.serverId === effectiveServerId &&
              (m.modelId === targetModel.id || m.modelId === prepared.model),
          ) === true;
        const verdict = InferenceAdmission.evaluateMemoryFitGuardrail({
          model: targetModel,
          memory: liveMemory,
          contextTokens: prepared.contextTokens,
          alreadyResident,
        });
        if (verdict.action === "warn") {
          memoryGuardrailAction = "warn";
        } else if (verdict.action === "downgrade" && targetSnapshot !== undefined) {
          const capacityRanked =
            routing.rankCapacityCandidates !== undefined
              ? yield* routing.rankCapacityCandidates({
                  memory: liveMemory,
                  loadedModels: liveLoadedModels ?? [],
                  requiredContextTokens: prepared.contextTokens,
                })
              : InferenceRouting.rankLocalCapacityCandidates({
                  snapshots: registrySnapshots,
                  memory: liveMemory,
                  loadedModels: liveLoadedModels ?? [],
                  requiredContextTokens: prepared.contextTokens,
                });

          // Prefer capacity-ranked fitting candidates on the current server, or any compatible local server.
          const fittingCrossServer = capacityRanked.filter(
            (entry) =>
              entry.verdict.action !== "downgrade" &&
              !isAutoJevModelId(entry.modelId) &&
              !(entry.serverId === effectiveServerId && entry.modelId === targetModel.id),
          );
          const sameServerCandidate = fittingCrossServer.find(
            (entry) => entry.serverId === effectiveServerId,
          );
          const crossServerCandidate =
            prepared.previousResponseId === undefined && Option.isSome(settingsOption)
              ? fittingCrossServer[0]
              : undefined;

          if (sameServerCandidate !== undefined) {
            prepared = encodePreparedBody(
              protocol!,
              { ...prepared.parsed, model: sameServerCandidate.modelId },
              undefined,
              Math.ceil(estimateJsonBudgetChars(prepared.parsed) / 4),
              undefined,
              prepared.namespaces,
            );
            memoryGuardrailAction = "downgrade";
          } else if (crossServerCandidate !== undefined && Option.isSome(settingsOption)) {
            const candidateSnapshot = registrySnapshots.find(
              (s) => s.id === crossServerCandidate.serverId,
            );
            const protocolOk =
              candidateSnapshot === undefined ||
              candidateSnapshot.apiProtocols === undefined ||
              candidateSnapshot.apiProtocols.includes(protocol!);
            const currentSettings = yield* settingsOption.value.getSettings.pipe(
              Effect.orElseSucceed(() => undefined),
            );
            const candidateConfig =
              currentSettings?.inferenceServers[crossServerCandidate.serverId];
            if (
              protocolOk &&
              candidateConfig !== undefined &&
              candidateConfig.enabled &&
              !("error" in parseBaseUrl(candidateConfig.baseUrl))
            ) {
              effectiveServerId = crossServerCandidate.serverId;
              effectiveConfig = candidateConfig;
              prepared = encodePreparedBody(
                protocol!,
                { ...prepared.parsed, model: crossServerCandidate.modelId },
                undefined,
                Math.ceil(estimateJsonBudgetChars(prepared.parsed) / 4),
                undefined,
                prepared.namespaces,
              );
              memoryGuardrailAction = "downgrade";
            } else {
              memoryGuardrailAction = "warn";
            }
          } else {
            memoryGuardrailAction = "warn";
          }
        }
      }
    }

    if (memoryGuardrailAction === "warn" || memoryGuardrailAction === "downgrade") {
      extraResponseHeaders["x-alstead-memory-guardrail"] = memoryGuardrailAction;
    }

    if (
      (protocol === "responses" || protocol === "chat-completions" || protocol === "messages") &&
      prepared.parsed !== undefined
    ) {
      const targetSnapshot = registrySnapshots.find((s) => s.id === effectiveServerId);
      const targetModel = targetSnapshot?.models.find(
        (m) => prepared.model === m.id || prepared.model.endsWith(`/${m.id}`),
      );
      const effectiveContextWindow = resolveEffectiveContextWindow(targetModel, targetSnapshot);
      if (effectiveContextWindow !== undefined) {
        const fitThresholdChars = Math.max(2_048, Math.floor(effectiveContextWindow * 0.65)) * 3;
        const estimatedChars = estimateJsonBudgetChars(prepared.parsed);
        if (estimatedChars > fitThresholdChars) {
          prepared = encodePreparedBody(
            protocol,
            prepared.parsed,
            undefined,
            Math.ceil(estimatedChars / 4),
            effectiveContextWindow,
            prepared.namespaces,
          );
        }
      }
    }

    // Activate `/v1/responses` -> `/v1/chat/completions` translation bridge when the effective
    // target server explicitly advertises `chat-completions` without `responses`, OR activate
    // Ollama native `/api/chat` with explicit `options.num_ctx` when a stock Ollama model omits
    // `servedContextWindow` (so Ollama allocates 16k-32k context instead of defaulting to 4,096).
    let effectiveRoute = route;
    let effectiveUpstreamProtocol: InferenceApiProtocol = protocol!;
    let upstreamBodyBytes = prepared.body;
    let translatedResponsesToChat = false;
    let translatedOllamaNativeChat = false;
    let ollamaNativeBodyBytes: Uint8Array | undefined;
    const effectiveTargetSnapshot = registrySnapshots.find((s) => s.id === effectiveServerId);
    const effectiveTargetModel = effectiveTargetSnapshot?.models.find(
      (m) => prepared.model === m.id || prepared.model.endsWith(`/${m.id}`),
    );
    const ollamaTargetNumCtx =
      prepared.parsed !== undefined && prepared.previousResponseId === undefined
        ? resolveOllamaTargetNumCtx(effectiveTargetModel, effectiveTargetSnapshot)
        : undefined;
    if (
      protocol === "responses" &&
      prepared.parsed !== undefined &&
      prepared.previousResponseId === undefined
    ) {
      if (
        effectiveTargetSnapshot?.apiProtocols !== undefined &&
        !effectiveTargetSnapshot.apiProtocols.includes("responses") &&
        effectiveTargetSnapshot.apiProtocols.includes("chat-completions")
      ) {
        const translatedChatBody = translateResponsesRequestToChatCompletions(prepared.parsed);
        upstreamBodyBytes = encodeJsonUint8Array(translatedChatBody);
        effectiveRoute = "chat/completions";
        effectiveUpstreamProtocol = "chat-completions";
        translatedResponsesToChat = true;
        extraResponseHeaders["x-alstead-protocol-bridge"] = "responses-to-chat-completions";
        if (ollamaTargetNumCtx !== undefined) {
          ollamaNativeBodyBytes = encodeJsonUint8Array(
            translateChatCompletionsToOllamaNativeChat(translatedChatBody, ollamaTargetNumCtx),
          );
          translatedOllamaNativeChat = true;
          extraResponseHeaders["x-alstead-ollama-num-ctx"] = String(ollamaTargetNumCtx);
        }
      } else if (ollamaTargetNumCtx !== undefined) {
        const translatedChatBody = translateResponsesRequestToChatCompletions(prepared.parsed);
        ollamaNativeBodyBytes = encodeJsonUint8Array(
          translateChatCompletionsToOllamaNativeChat(translatedChatBody, ollamaTargetNumCtx),
        );
        translatedOllamaNativeChat = true;
        translatedResponsesToChat = true;
        effectiveUpstreamProtocol = "chat-completions";
        extraResponseHeaders["x-alstead-ollama-num-ctx"] = String(ollamaTargetNumCtx);
      }
    } else if (
      protocol === "chat-completions" &&
      prepared.parsed !== undefined &&
      effectiveTargetSnapshot?.engine?.toLowerCase().includes("ollama") === true
    ) {
      const hoisted = hoistToolImagesForChatCompletions(prepared.parsed);
      const effectiveChatBody = hoisted ?? prepared.parsed;
      if (hoisted !== undefined) {
        upstreamBodyBytes = encodeJsonUint8Array(hoisted);
      }
      if (ollamaTargetNumCtx !== undefined) {
        ollamaNativeBodyBytes = encodeJsonUint8Array(
          translateChatCompletionsToOllamaNativeChat(effectiveChatBody, ollamaTargetNumCtx),
        );
        translatedOllamaNativeChat = true;
        extraResponseHeaders["x-alstead-ollama-num-ctx"] = String(ollamaTargetNumCtx);
      }
    }

    const staticPrefixHash =
      prepared.staticPrefix === undefined ? null : yield* fingerprint(prepared.staticPrefix);
    const { purpose, runId, parentRunId } = yield* attribute(caller);
    const requestId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
    const watchdogEnabled = effectiveConfig.watchdog?.enabled !== false;
    // Content/loop watchdogs inspect streamed tokens; non-streaming requests still enforce bounded deadlines.
    const watching = prepared.streaming && watchdogEnabled;
    const watchdog = makeInferenceWatchdog();
    let pendingStop: WatchdogReason | undefined;
    let progressed = false;
    const meter = makeUsageMeter(
      effectiveUpstreamProtocol,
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
      const nativeTimings = meter.timings();
      const responseId = meter.responseId();
      if (responseId !== undefined) yield* routing.rememberResponse(responseId, target.serverId);
      const ttftMs =
        marks.firstContentAt !== undefined && marks.dispatchedAt !== undefined
          ? marks.firstContentAt - marks.dispatchedAt
          : !prepared.streaming && nativeTimings.promptEvalMs !== null
            ? Math.round(nativeTimings.promptEvalMs)
            : null;
      const decodeMs =
        status !== "completed"
          ? null
          : marks.firstContentAt !== undefined
            ? completedAt - marks.firstContentAt
            : !prepared.streaming && nativeTimings.evalMs !== null
              ? Math.round(nativeTimings.evalMs)
              : !prepared.streaming &&
                  marks.dispatchedAt !== undefined &&
                  usage.completionTokens !== null &&
                  usage.completionTokens > 0
                ? Math.max(0, completedAt - marks.dispatchedAt)
                : null;
      if (status === "completed") {
        recordRecentDecodeSpeed({
          serverId: target.serverId,
          model: prepared.model,
          completionTokens: usage.completionTokens,
          decodeMs,
          nativeTokensPerSecond: nativeTimings.decodeTokensPerSecond,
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
        ttftMs,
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
        protocol: effectiveUpstreamProtocol,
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

    const recordBreakerFailure = (
      targetServerId: InferenceServerId,
      kind: InferenceRouting.CircuitFailureKind,
    ) =>
      routing.recordFailure !== undefined
        ? routing.recordFailure(targetServerId, kind, prepared.model).pipe(
            Effect.asVoid,
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.void;

    const recordBreakerSuccess = (targetServerId: InferenceServerId) =>
      routing.recordSuccess !== undefined
        ? routing
            .recordSuccess(targetServerId, prepared.model)
            .pipe(Effect.orElseSucceed(() => undefined))
        : Effect.void;

    // Only failures before response headers are committed move the request to the next target,
    // and a target that is not ready (or whose circuit is open) is skipped when another follows it.
    let upstream: HttpClientResponse.HttpClientResponse | undefined;
    let bufferedErrorResponse:
      | {
          readonly status: number;
          readonly headers: Readonly<Record<string, string | undefined>>;
          readonly body: string;
        }
      | undefined;
    let pendingFailover:
      | {
          readonly reason: InferenceRouting.FailoverReason;
          readonly from: InferenceServerId;
        }
      | undefined;

    const recordFailoverHeaders = (
      reason: InferenceRouting.FailoverReason,
      from: InferenceServerId,
      to: InferenceServerId,
    ) => {
      extraResponseHeaders["x-alstead-failover-reason"] = reason;
      extraResponseHeaders["x-alstead-failover-from"] = from;
      extraResponseHeaders["x-alstead-failover-to"] = to;
    };

    const failoverPolicyHeader = request.headers["x-alstead-failover-policy"]?.trim().toLowerCase();
    const usageLimitLocalFailoverOptIn =
      failoverPolicyHeader === "none" || failoverPolicyHeader === "off"
        ? false
        : failoverPolicyHeader === "local-lane" || autoRoutingAttempted;

    const tryUsageLimitLocalFailover = Effect.fnUntraced(function* (
      failedServerId: InferenceServerId,
      attemptedCount: number,
    ) {
      if (
        !usageLimitLocalFailoverOptIn ||
        prepared.parsed === undefined ||
        prepared.previousResponseId !== undefined
      ) {
        return undefined;
      }
      const excludedServerIds = new Set<InferenceServerId>(
        plan.success.slice(0, attemptedCount).map((entry) => entry.serverId),
      );
      excludedServerIds.add(failedServerId);
      const routingInput = extractTaskRoutingInput(protocol!, prepared.parsed);
      const decision = TaskModelRouter.selectUsageLimitLocalFailover({
        failedServerId,
        failedModel: prepared.model,
        excludedServerIds,
        ...(routingReceipt !== undefined ? { preferredLane: routingReceipt.decidedLane } : {}),
        prompt: routingInput.prompt,
        ...(routingInput.history !== undefined ? { history: routingInput.history } : {}),
        ...(routingInput.hasImageAttachments !== undefined
          ? { hasImageAttachments: routingInput.hasImageAttachments }
          : {}),
        protocol: protocol!,
        contextTokens: prepared.contextTokens,
        policy: activePolicy,
        servers: registrySnapshots,
        ...(liveLoadedModels !== undefined ? { loadedModels: liveLoadedModels } : {}),
        ...(liveMemory !== undefined ? { memory: liveMemory } : {}),
        tokensPerSecond: getRecentDecodeTokensPerSecond(),
      });
      sharedTaskRoutingRuntime?.onUsageLimitFailover?.(decision);
      if (
        !decision.eligible ||
        decision.targetServerId === null ||
        decision.targetModel === null ||
        decision.targetEndpoint === null
      ) {
        return undefined;
      }
      const targetServerId = decision.targetServerId;
      const targetModel = decision.targetModel;
      let targetBase = parseBaseUrl(decision.targetEndpoint);
      let targetApiKey = "";
      if (Option.isSome(settingsOption)) {
        const currentSettings = yield* settingsOption.value.getSettings.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const configured = currentSettings?.inferenceServers[targetServerId];
        if (configured !== undefined) {
          if (!configured.enabled) return undefined;
          const parsedConfigured = parseBaseUrl(configured.baseUrl);
          if ("error" in parsedConfigured) return undefined;
          targetBase = parsedConfigured;
          targetApiKey = configured.apiKey.trim();
        }
      }
      if ("error" in targetBase) return undefined;

      const localPrepared = encodePreparedBody(
        protocol!,
        { ...prepared.parsed, model: targetModel },
        undefined,
        Math.ceil(estimateJsonBudgetChars(prepared.parsed) / 4),
        undefined,
        prepared.namespaces,
      );
      let localRoute = route;
      let localUpstreamProtocol: InferenceApiProtocol = protocol!;
      let localBodyBytes = localPrepared.body;
      let localTranslatedResponsesToChat = false;
      let localTranslatedOllamaNativeChat = false;
      let localOllamaNativeBodyBytes: Uint8Array | undefined;
      const localTargetSnapshot = registrySnapshots.find((s) => s.id === targetServerId);
      const localTargetModel = localTargetSnapshot?.models.find(
        (m) => targetModel === m.id || targetModel.endsWith(`/${m.id}`),
      );
      const localOllamaNumCtx =
        localPrepared.parsed !== undefined
          ? resolveOllamaTargetNumCtx(localTargetModel, localTargetSnapshot)
          : undefined;
      if (
        protocol === "responses" &&
        localPrepared.parsed !== undefined &&
        localTargetSnapshot?.apiProtocols !== undefined &&
        !localTargetSnapshot.apiProtocols.includes("responses") &&
        localTargetSnapshot.apiProtocols.includes("chat-completions")
      ) {
        const translatedChatBody = translateResponsesRequestToChatCompletions(localPrepared.parsed);
        localBodyBytes = encodeJsonUint8Array(translatedChatBody);
        localRoute = "chat/completions";
        localUpstreamProtocol = "chat-completions";
        localTranslatedResponsesToChat = true;
        if (localOllamaNumCtx !== undefined) {
          localOllamaNativeBodyBytes = encodeJsonUint8Array(
            translateChatCompletionsToOllamaNativeChat(translatedChatBody, localOllamaNumCtx),
          );
          localTranslatedOllamaNativeChat = true;
        }
      } else if (
        protocol === "responses" &&
        localPrepared.parsed !== undefined &&
        localOllamaNumCtx !== undefined
      ) {
        const translatedChatBody = translateResponsesRequestToChatCompletions(localPrepared.parsed);
        localOllamaNativeBodyBytes = encodeJsonUint8Array(
          translateChatCompletionsToOllamaNativeChat(translatedChatBody, localOllamaNumCtx),
        );
        localTranslatedOllamaNativeChat = true;
        localTranslatedResponsesToChat = true;
        localUpstreamProtocol = "chat-completions";
      } else if (
        protocol === "chat-completions" &&
        localPrepared.parsed !== undefined &&
        localTargetSnapshot?.engine?.toLowerCase().includes("ollama") === true
      ) {
        const hoisted = hoistToolImagesForChatCompletions(localPrepared.parsed);
        const effectiveChatBody = hoisted ?? localPrepared.parsed;
        if (hoisted !== undefined) {
          localBodyBytes = encodeJsonUint8Array(hoisted);
        }
        if (localOllamaNumCtx !== undefined) {
          localOllamaNativeBodyBytes = encodeJsonUint8Array(
            translateChatCompletionsToOllamaNativeChat(effectiveChatBody, localOllamaNumCtx),
          );
          localTranslatedOllamaNativeChat = true;
        }
      }

      const localAttempt = yield* Scope.fork(lifetime);
      if (routing.acquireProbeLease !== undefined) {
        const probeAllowed = yield* routing.acquireProbeLease(targetServerId, targetModel).pipe(
          Scope.provide(localAttempt),
          Effect.orElseSucceed(() => true),
        );
        if (!probeAllowed) {
          yield* Scope.close(localAttempt, Exit.void);
          return undefined;
        }
      }
      const localAdmitted = yield* admission
        .admit({ serverId: targetServerId, purpose, threadId: caller.threadId })
        .pipe(Scope.provide(localAttempt), untilRevoked, Effect.result);
      if (localAdmitted._tag === "Failure") {
        yield* Scope.close(localAttempt, Exit.void);
        if (localAdmitted.failure === REVOKED) {
          return { revoked: true as const };
        }
        return undefined;
      }

      const localDispatchedAt = yield* Clock.currentTimeMillis;
      yield* Ref.set(milestones, {
        admittedAt: localDispatchedAt,
        dispatchedAt: localDispatchedAt,
      });
      yield* Ref.set(served, { serverId: targetServerId, fallbackFrom: failedServerId });

      const headerDeadlineMs = watchdogEnabled
        ? FIRST_CONTENT_TIMEOUT_MS
        : DEFAULT_RUN_MAX_DURATION_MS;
      const localAttemptUrl =
        localTranslatedOllamaNativeChat && localOllamaNativeBodyBytes !== undefined
          ? `${targetBase.base.replace(/\/v1\/?$/, "").replace(/\/+$/, "")}/api/chat`
          : `${targetBase.base}/${localRoute}`;
      const localAttemptBodyBytes =
        localTranslatedOllamaNativeChat && localOllamaNativeBodyBytes !== undefined
          ? localOllamaNativeBodyBytes
          : localBodyBytes;
      let localAnswered = yield* HttpClient.withScope(client)
        .execute(
          HttpClientRequest.post(localAttemptUrl).pipe(
            HttpClientRequest.setHeaders(upstreamHeaders(request, targetApiKey)),
            HttpClientRequest.bodyUint8Array(localAttemptBodyBytes, "application/json"),
          ),
        )
        .pipe(
          untilRevoked,
          Effect.timeoutOption(Duration.millis(headerDeadlineMs)),
          Scope.provide(localAttempt),
          Effect.result,
        );

      if (
        localTranslatedOllamaNativeChat &&
        localAnswered._tag === "Success" &&
        Option.isSome(localAnswered.success) &&
        localAnswered.success.value.status === 404
      ) {
        yield* Stream.runDrain(localAnswered.success.value.stream).pipe(Effect.ignore);
        localTranslatedOllamaNativeChat = false;
        if (
          protocol === "responses" &&
          !(
            localTargetSnapshot?.apiProtocols !== undefined &&
            !localTargetSnapshot.apiProtocols.includes("responses") &&
            localTargetSnapshot.apiProtocols.includes("chat-completions")
          )
        ) {
          localTranslatedResponsesToChat = false;
          localUpstreamProtocol = protocol;
        }
        localAnswered = yield* HttpClient.withScope(client)
          .execute(
            HttpClientRequest.post(`${targetBase.base}/${localRoute}`).pipe(
              HttpClientRequest.setHeaders(upstreamHeaders(request, targetApiKey)),
              HttpClientRequest.bodyUint8Array(localBodyBytes, "application/json"),
            ),
          )
          .pipe(
            untilRevoked,
            Effect.timeoutOption(Duration.millis(headerDeadlineMs)),
            Scope.provide(localAttempt),
            Effect.result,
          );
      }

      if (localAnswered._tag === "Failure") {
        yield* Scope.close(localAttempt, Exit.void);
        if (localAnswered.failure === REVOKED) {
          return { revoked: true as const };
        }
        return undefined;
      }
      if (Option.isNone(localAnswered.success)) {
        yield* Scope.close(localAttempt, Exit.void);
        return undefined;
      }
      const localCandidate = localAnswered.success.value;
      if (InferenceRouting.isTransientFailoverStatus(localCandidate.status)) {
        yield* recordBreakerFailure(targetServerId, "transient_http");
        yield* Scope.close(localAttempt, Exit.void);
        return undefined;
      }
      if (localCandidate.status >= 200 && localCandidate.status < 300) {
        yield* recordBreakerSuccess(targetServerId);
      }
      prepared = localPrepared;
      effectiveRoute = localRoute;
      effectiveUpstreamProtocol = localUpstreamProtocol;
      translatedResponsesToChat = localTranslatedResponsesToChat;
      translatedOllamaNativeChat = localTranslatedOllamaNativeChat;
      if (localTranslatedOllamaNativeChat && localOllamaNumCtx !== undefined) {
        extraResponseHeaders["x-alstead-ollama-num-ctx"] = String(localOllamaNumCtx);
      } else {
        delete extraResponseHeaders["x-alstead-ollama-num-ctx"];
      }
      if (localTranslatedResponsesToChat) {
        extraResponseHeaders["x-alstead-protocol-bridge"] = "responses-to-chat-completions";
      }
      if (decision.receipt !== null) {
        routingReceipt = decision.receipt;
        if (activeRouter !== undefined) {
          yield* activeRouter
            .recordReceipt(decision.receipt)
            .pipe(Effect.orElseSucceed(() => undefined));
        }
        if (activeTelemetry !== undefined) {
          yield* activeTelemetry
            .recordReceipt(decision.receipt)
            .pipe(Effect.orElseSucceed(() => undefined));
        }
      }
      recordFailoverHeaders("usage_limit", failedServerId, targetServerId);
      return { revoked: false as const, response: localCandidate };
    });

    for (const [index, target] of plan.success.entries()) {
      const next = plan.success[index + 1];
      if (next !== undefined && !target.ready) {
        if (pendingFailover === undefined) {
          let skipReason: InferenceRouting.FailoverReason = "server_not_ready";
          if (routing.circuitState !== undefined) {
            const state = yield* routing
              .circuitState(target.serverId, prepared.model)
              .pipe(Effect.orElseSucceed(() => undefined));
            const srvState = yield* routing
              .circuitState(target.serverId)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (state?.state === "open" || srvState?.state === "open") {
              skipReason = "circuit_open";
            }
          }
          pendingFailover = { reason: skipReason, from: target.serverId };
        }
        continue;
      }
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
          yield* recordBreakerFailure(target.serverId, "transport");
          yield* finish("failed");
          return errorResponse(502, "upstream_error", describeUpstreamError(health.failure));
        }
        if (!health.success.ok) {
          yield* recordBreakerFailure(target.serverId, "transport");
          yield* finish("failed");
          return errorResponse(
            health.success.timedOut ? 504 : 502,
            health.success.timedOut ? "preflight_timeout" : "upstream_error",
            health.success.reason,
          );
        }
      }
      const attempt = yield* Scope.fork(lifetime);
      // Acquire half-open probe lease inside `attempt` Scope so interruption/revocation/abort ALWAYS releases `probeInFlight`.
      if (routing.acquireProbeLease !== undefined) {
        const probeAllowed = yield* routing.acquireProbeLease(target.serverId, prepared.model).pipe(
          Scope.provide(attempt),
          Effect.orElseSucceed(() => true),
        );
        if (!probeAllowed) {
          yield* Scope.close(attempt, Exit.void);
          if (next !== undefined) {
            pendingFailover ??= { reason: "circuit_open", from: target.serverId };
            continue;
          }
          yield* finish("rejected");
          let breakerMessage =
            "The model server circuit breaker already has a recovery probe in flight; retry shortly.";
          const retryHeaders: Record<string, string> = {};
          if (routing.circuitState !== undefined) {
            const [srvState, mdlState] = yield* Effect.all([
              routing.circuitState(target.serverId).pipe(Effect.orElseSucceed(() => undefined)),
              routing
                .circuitState(target.serverId, prepared.model)
                .pipe(Effect.orElseSucceed(() => undefined)),
            ]);
            const openEntry =
              srvState?.state === "open"
                ? srvState
                : mdlState?.state === "open"
                  ? mdlState
                  : undefined;
            if (openEntry !== undefined) {
              const nowMs = yield* Clock.currentTimeMillis;
              const remainingSec =
                openEntry.openedAtMs !== null
                  ? Math.max(
                      1,
                      Math.ceil(
                        (openEntry.openedAtMs +
                          InferenceRouting.DEFAULT_CIRCUIT_COOLDOWN_MS -
                          nowMs) /
                          1000,
                      ),
                    )
                  : Math.ceil(InferenceRouting.DEFAULT_CIRCUIT_COOLDOWN_MS / 1000);
              const serverLabel =
                registrySnapshots.find((s) => s.id === target.serverId)?.displayName ??
                target.serverId;
              breakerMessage = `Local model server "${serverLabel}" is unavailable after repeated connection failures (retrying in ${remainingSec}s). Make sure it is running or switch to another model.`;
              retryHeaders["retry-after"] = String(remainingSec);
            }
          }
          return HttpServerResponse.jsonUnsafe(
            {
              error: {
                message: breakerMessage,
                type: "server_error",
                code: "circuit_open",
              },
            },
            { status: 503, headers: retryHeaders },
          );
        }
      }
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

      const useOllamaNativeForAttempt =
        translatedOllamaNativeChat &&
        ollamaNativeBodyBytes !== undefined &&
        target.serverId === effectiveServerId;
      if (!useOllamaNativeForAttempt && translatedOllamaNativeChat) {
        translatedOllamaNativeChat = false;
        const fallbackSnap = registrySnapshots.find((s) => s.id === target.serverId);
        if (
          protocol === "responses" &&
          !(
            fallbackSnap?.apiProtocols !== undefined &&
            !fallbackSnap.apiProtocols.includes("responses") &&
            fallbackSnap.apiProtocols.includes("chat-completions")
          )
        ) {
          translatedResponsesToChat = false;
          effectiveUpstreamProtocol = protocol;
        }
        delete extraResponseHeaders["x-alstead-ollama-num-ctx"];
      }
      const attemptUrl = useOllamaNativeForAttempt
        ? `${target.base.replace(/\/v1\/?$/, "").replace(/\/+$/, "")}/api/chat`
        : `${target.base}/${effectiveRoute}`;
      const attemptBodyBytes = useOllamaNativeForAttempt
        ? ollamaNativeBodyBytes!
        : upstreamBodyBytes;

      const executeAttempt = (url: string, bodyBytes: Uint8Array) =>
        HttpClient.withScope(client)
          .execute(
            HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeaders(upstreamHeaders(request, target.apiKey)),
              HttpClientRequest.bodyUint8Array(bodyBytes, "application/json"),
            ),
          )
          .pipe(untilRevoked);
      // A server holding back its headers holds the slot too, so BOTH streaming and non-streaming
      // requests enforce a bounded deadline starting at dispatch so slots can never deadlock.
      const headerDeadlineMs = watchdogEnabled
        ? FIRST_CONTENT_TIMEOUT_MS
        : DEFAULT_RUN_MAX_DURATION_MS;
      let answered = yield* executeAttempt(attemptUrl, attemptBodyBytes).pipe(
        Effect.timeoutOption(Duration.millis(headerDeadlineMs)),
        Scope.provide(attempt),
        Effect.result,
      );

      // If an OpenAI-compatible mock/proxy does not expose Ollama's native `/api/chat` (404),
      // fall back seamlessly to the standard `/v1/*` route on the same server.
      if (
        useOllamaNativeForAttempt &&
        answered._tag === "Success" &&
        Option.isSome(answered.success) &&
        answered.success.value.status === 404
      ) {
        yield* Stream.runDrain(answered.success.value.stream).pipe(Effect.ignore);
        translatedOllamaNativeChat = false;
        if (
          protocol === "responses" &&
          !(
            effectiveTargetSnapshot?.apiProtocols !== undefined &&
            !effectiveTargetSnapshot.apiProtocols.includes("responses") &&
            effectiveTargetSnapshot.apiProtocols.includes("chat-completions")
          )
        ) {
          translatedResponsesToChat = false;
          effectiveUpstreamProtocol = protocol;
        }
        delete extraResponseHeaders["x-alstead-ollama-num-ctx"];
        answered = yield* executeAttempt(
          `${target.base}/${effectiveRoute}`,
          upstreamBodyBytes,
        ).pipe(
          Effect.timeoutOption(Duration.millis(headerDeadlineMs)),
          Scope.provide(attempt),
          Effect.result,
        );
      }

      if (answered._tag === "Success") {
        if (Option.isSome(answered.success)) {
          const candidate = answered.success.value;
          // Pre-header failover on transient HTTP 429/502/503/504
          if (InferenceRouting.isTransientFailoverStatus(candidate.status)) {
            const failReason =
              InferenceRouting.classifyFailoverReason({ status: candidate.status }) ??
              "upstream_unavailable";
            yield* recordBreakerFailure(target.serverId, "transient_http");
            if (next !== undefined) {
              pendingFailover ??= { reason: failReason, from: target.serverId };
              yield* Scope.close(attempt, Exit.void);
              continue;
            }
            if (failReason === "usage_limit") {
              yield* Scope.close(attempt, Exit.void);
              const localFallback = yield* tryUsageLimitLocalFailover(target.serverId, index + 1);
              if (localFallback?.revoked === true) return yield* revokedResponse;
              if (localFallback !== undefined) {
                upstream = localFallback.response;
                break;
              }
            }
            if (pendingFailover !== undefined && target.fallbackFrom !== null) {
              recordFailoverHeaders(pendingFailover.reason, pendingFailover.from, target.serverId);
            }
            upstream = candidate;
            break;
          }
          // Pre-header OOM & usage-limit inspection on HTTP 500
          if (candidate.status === 500) {
            const errBody = yield* candidate.text.pipe(
              Effect.timeoutOption(Duration.seconds(5)),
              Effect.map((opt) =>
                Option.isSome(opt) ? opt.value.slice(0, 256 * 1024) : FALLBACK_UPSTREAM_500_BODY,
              ),
              Effect.orElseSucceed(() => FALLBACK_UPSTREAM_500_BODY),
            );
            const isOom = InferenceRouting.isOomErrorBody(errBody);
            const isUsageLimit = !isOom && InferenceRouting.isUsageLimitErrorBody(errBody);
            if (isOom) {
              yield* recordBreakerFailure(target.serverId, "oom");
              if (next !== undefined) {
                pendingFailover ??= { reason: "oom", from: target.serverId };
                yield* Scope.close(attempt, Exit.void);
                continue;
              }
            } else if (isUsageLimit) {
              yield* recordBreakerFailure(target.serverId, "transient_http");
              if (next !== undefined) {
                pendingFailover ??= { reason: "usage_limit", from: target.serverId };
                yield* Scope.close(attempt, Exit.void);
                continue;
              }
              yield* Scope.close(attempt, Exit.void);
              const localFallback = yield* tryUsageLimitLocalFailover(target.serverId, index + 1);
              if (localFallback?.revoked === true) return yield* revokedResponse;
              if (localFallback !== undefined) {
                upstream = localFallback.response;
                break;
              }
            }
            if (pendingFailover !== undefined && target.fallbackFrom !== null) {
              recordFailoverHeaders(pendingFailover.reason, pendingFailover.from, target.serverId);
            }
            bufferedErrorResponse = {
              status: candidate.status,
              headers: candidate.headers,
              body: errBody,
            };
            break;
          }
          if (candidate.status >= 200 && candidate.status < 300) {
            yield* recordBreakerSuccess(target.serverId);
          }
          if (pendingFailover !== undefined && target.fallbackFrom !== null) {
            recordFailoverHeaders(pendingFailover.reason, pendingFailover.from, target.serverId);
          }
          upstream = candidate;
          break;
        }
        yield* recordBreakerFailure(target.serverId, "transport");
        if (next !== undefined) {
          pendingFailover ??= { reason: "upstream_unavailable", from: target.serverId };
          yield* Scope.close(attempt, Exit.void);
          continue;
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
      const isTransientTransport =
        InferenceRouting.isPreDispatchFailure(answered.failure) ||
        InferenceRouting.isTransientTransportFailure(answered.failure);
      if (isTransientTransport) {
        yield* recordBreakerFailure(target.serverId, "transport");
      }
      const canFailoverSameRequest =
        InferenceRouting.isPreDispatchFailure(answered.failure) ||
        InferenceRouting.isConnectTimeoutFailure(answered.failure);
      if (next === undefined || !canFailoverSameRequest) {
        yield* finish("failed");
        return errorResponse(502, "upstream_error", describeUpstreamError(answered.failure));
      }
      pendingFailover ??= {
        reason:
          InferenceRouting.classifyFailoverReason({ error: answered.failure }) ?? "connect_error",
        from: target.serverId,
      };
      yield* Scope.close(attempt, Exit.void);
    }

    if (bufferedErrorResponse !== undefined) {
      yield* finish("failed");
      return HttpServerResponse.text(bufferedErrorResponse.body, {
        status: bufferedErrorResponse.status,
        headers: responseHeaders(
          bufferedErrorResponse.headers,
          routingReceipt,
          extraResponseHeaders,
        ),
        ...(bufferedErrorResponse.headers["content-type"] === undefined
          ? {}
          : { contentType: bufferedErrorResponse.headers["content-type"] }),
      });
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

    const bridgeResponseId = `resp_${requestId.replace(/-/g, "").slice(0, 16)}`;

    // Non-streaming `/api/chat` or `/v1/responses` -> `/v1/chat/completions` bridge translation.
    if (
      (translatedOllamaNativeChat || translatedResponsesToChat) &&
      !prepared.streaming &&
      succeeded
    ) {
      const readDeadlineMs = watchdogEnabled ? IDLE_TIMEOUT_MS : DEFAULT_RUN_MAX_DURATION_MS;
      const rawUpstreamTextOpt = yield* upstream.text.pipe(
        untilRevoked,
        Effect.timeoutOption(Duration.millis(readDeadlineMs)),
        Effect.result,
      );
      if (rawUpstreamTextOpt._tag === "Failure") {
        if (rawUpstreamTextOpt.failure === REVOKED) return yield* revokedResponse;
        yield* finish("failed");
        return errorResponse(
          502,
          "upstream_error",
          "Failed to read upstream chat completion body.",
        );
      }
      if (Option.isNone(rawUpstreamTextOpt.success)) {
        yield* recordStop("idle");
        yield* finish("failed", "idle");
        return errorResponse(504, "t3_watchdog_idle", STOP_MESSAGES.idle);
      }
      let rawChatText = rawUpstreamTextOpt.success.value;
      if (translatedOllamaNativeChat) {
        const chatObj = translateOllamaNativeChatRawResponseToChatCompletions(
          rawChatText,
          prepared.model,
          bridgeResponseId,
          Math.floor(receivedAt / 1000),
        );
        if (chatObj === null) {
          yield* finish("failed");
          return errorResponse(
            502,
            "upstream_error",
            "The model server returned malformed JSON for an Ollama chat completion.",
          );
        }
        rawChatText = new TextDecoder().decode(encodeJsonUint8Array(chatObj));
      }
      meter.push(new TextEncoder().encode(rawChatText));
      let translatedResponse: Record<string, unknown> | null;
      if (translatedResponsesToChat) {
        translatedResponse = translateChatCompletionsRawResponseToResponses(
          rawChatText,
          prepared.model,
        );
      } else {
        try {
          const parsedChat = decodeJsonUnknown(rawChatText);
          translatedResponse = isRecord(parsedChat) ? parsedChat : null;
        } catch {
          translatedResponse = null;
        }
      }
      if (translatedResponse === null) {
        yield* finish("failed");
        return errorResponse(
          502,
          "upstream_error",
          "The model server returned malformed JSON for a bridged chat completion.",
        );
      }
      if (
        (translatedResponse.status === "failed" || !Array.isArray(translatedResponse.choices)) &&
        isRecord(translatedResponse.error)
      ) {
        const err = translatedResponse.error;
        const code = typeof err.code === "string" && err.code !== "" ? err.code : "upstream_error";
        const message =
          typeof err.message === "string" && err.message !== ""
            ? err.message
            : "The model server returned an error in a bridged chat completion.";
        yield* finish("failed");
        return errorResponse(502, code, message);
      }
      let finalPayload: unknown = translatedResponse;
      if (prepared.namespaces !== undefined) {
        const restorer = makeResponseRestorer(prepared.namespaces, false);
        const encoded = encodeJsonUint8Array(translatedResponse);
        const pushed = restorer.push(encoded);
        const flushed = restorer.flush();
        const combined = new Uint8Array(pushed.byteLength + flushed.byteLength);
        combined.set(pushed, 0);
        combined.set(flushed, pushed.byteLength);
        try {
          finalPayload = decodeJsonUnknown(new TextDecoder().decode(combined));
        } catch {
          finalPayload = translatedResponse;
        }
      }
      yield* finish("completed");
      return HttpServerResponse.jsonUnsafe(finalPayload, {
        status: upstream.status,
        headers: responseHeaders(upstream.headers, routingReceipt, extraResponseHeaders),
      });
    }

    const enforceBodyDeadline = watchdogEnabled && succeeded;
    if (enforceBodyDeadline) {
      const startedAt = (yield* Ref.get(milestones)).dispatchedAt ?? receivedAt;
      yield* Ref.set(lastProgressAt, startedAt);
      // The fiber lives in the request lease, so every terminal path stops it (streaming & non-streaming).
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
      (stream) => {
        if (!translatedOllamaNativeChat || !prepared.streaming || !succeeded) return stream;
        const ollamaTranslator = makeOllamaNativeChatToChatCompletionsStreamTranslator(
          bridgeResponseId,
          prepared.model,
          Math.floor(receivedAt / 1000),
        );
        return stream.pipe(
          Stream.map(ollamaTranslator.push),
          Stream.concat(
            Stream.unwrap(
              Ref.get(stoppedFor).pipe(
                Effect.map((stopped) =>
                  stopped === undefined ? Stream.sync(ollamaTranslator.flush) : Stream.empty,
                ),
              ),
            ),
          ),
          Stream.filter((chunk) => chunk.length > 0),
        );
      },
      // Untraced per chunk: the request span already covers the stream.
      Stream.tap((chunk) => {
        const first = meter.push(chunk);
        const moved = progressed || (!prepared.streaming && chunk.byteLength > 0);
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
        enforceBodyDeadline
          ? stream.pipe(Stream.interruptWhen(Deferred.await(stopSignal)))
          : stream,
      (stream) => {
        if (!translatedResponsesToChat || !prepared.streaming || !succeeded) return stream;
        const translator = makeChatCompletionsToResponsesStreamTranslator(
          bridgeResponseId,
          prepared.model,
        );
        return stream.pipe(
          Stream.map(translator.push),
          Stream.concat(
            Stream.unwrap(
              Ref.get(stoppedFor).pipe(
                Effect.map((stopped) =>
                  stopped === undefined ? Stream.sync(translator.flush) : Stream.empty,
                ),
              ),
            ),
          ),
          Stream.filter((chunk) => chunk.length > 0),
        );
      },
      // A stopped streamed reply ends with the protocol's error event; a stopped non-streaming
      // mid-body response explicitly fails the stream so callers never receive a truncated 200 OK.
      Stream.concat(
        Stream.unwrap(
          Ref.modify(stoppedFor, (current) => [current, current ?? "finished"] as const).pipe(
            Effect.map((reason) => {
              if (reason === undefined || reason === "finished") {
                return Stream.empty;
              }
              if (!prepared.streaming) {
                return Stream.fail(new Error(STOP_MESSAGES[reason]));
              }
              return Stream.make(stopNotice(protocol!, reason));
            }),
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
      headers: responseHeaders(upstream.headers, routingReceipt, extraResponseHeaders),
      ...((translatedResponsesToChat || translatedOllamaNativeChat) &&
      prepared.streaming &&
      succeeded
        ? { contentType: "text/event-stream" }
        : upstream.headers["content-type"] === undefined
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
