import type {
  NodeId,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderRetry,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";

import * as IdAllocator from "./IdAllocator.ts";
import * as Schema from "effect/Schema";

/** Raised when portable history does not fit the target provider's context window. */
export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "Insufficient context allowance for the provider handoff. Compact the target conversation or use a larger-context model; the current request has not been truncated.";
  }
}

export const MAX_PROVIDER_FAILURE_MESSAGE_LENGTH = 4_096;
export const MAX_PROVIDER_FAILURE_CODE_LENGTH = 128;

const DEFAULT_PROVIDER_FAILURE_MESSAGE = "Provider turn failed.";

const WRAPPER_ERROR_TAGS = new Set<string>([
  "OrchestrationEffectExecutionError",
  "ProviderTurnStartError",
  "ProviderSessionOpenError",
  "ProviderAdapterOpenSessionError",
  "ProviderAdapterEnsureThreadError",
  "ProviderAdapterResumeThreadError",
  "ProviderAdapterForkThreadError",
  "ProviderAdapterTurnStartError",
  "ProviderAdapterEventStreamError",
  "RpcClientError",
  "RpcClientDefect",
]);

const NON_RETRYABLE_PERSISTENCE_EXCLUSION_TAGS = new Set<string>([
  "EventSinkWriteError",
  "ProjectionStoreReadError",
]);

const NON_RETRYABLE_PROVIDER_ERROR_TAGS = new Set<string>([
  "ContextHandoffBudgetError",
  "ProviderSetupError",
  "ProviderAdapterProtocolError",
  "ProviderAdapterRegistryLookupError",
]);

const NON_RETRYABLE_ACP_ERROR_CODES = new Set<number>([
  -32600, // Invalid request
  -32601, // Method not found
  -32602, // Invalid params (including invalid model / config option selection)
  -32000, // Authentication required (after auth fallback already failed or cannot run)
  -32002, // Resource not found
]);

const NON_RETRYABLE_ACP_CONFIG_METHODS = new Set<string>([
  "session/set_config_option",
  "session/set_model",
  "authenticate",
]);

const NON_RETRYABLE_SYSTEM_ERROR_CODES = new Set<string>([
  "ECONNREFUSED",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EISDIR",
  "ENOTDIR",
  "ENOEXEC",
]);

const GENERIC_ACP_REQUEST_MESSAGE_PATTERN =
  /^(?:internal error|invalid params|invalid request|server error|method not found|resource not found|parse error|request failed|unknown error)\.?$/iu;

const NON_RETRYABLE_SESSION_OPEN_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bECONNREFUSED\b|connection refused/iu,
  /\b(?:ENOENT|EACCES|ENOEXEC)\b|no such file or directory|command not found|\b(?:binary|executable|command)\b[^.\n]{0,60}\b(?:not found|not installed|missing)\b/iu,
  /invalid value\b[^.\n]{0,120}\bfor session config option\b/iu,
  /\b(?:invalid|unknown|unsupported|unavailable|unrecognized)\s+model\b/iu,
  /\bmodel\b[^.\n]{0,80}\b(?:not found|does not exist|is not available|is not supported|not supported|unavailable|rejected|invalid)\b/iu,
  /\b(?:session\/set_config_option|set_config_option|config option)\b[^.\n]{0,80}\b(?:rejected|invalid|unsupported|not found|failed)\b/iu,
  /\b(?:http|status)\s*[:=]?\s*(?:400|401|403|404|405|422)\b/iu,
  /\b(?:400\s+bad\s+request|401\s+unauthorized|403\s+forbidden|404\s+not\s+found|422\s+unprocessable)\b/iu,
  /\b(?:unauthorized|forbidden|invalid[_ ]api[_ ]key|invalid[_ ]request[_ ]error|authentication\s+(?:failed|required)|invalid\s+credentials|permission[_ ]denied|not\s+authenticated)\b/iu,
  /did not advertise configured authentication method|cannot run inside a headless provider session/iu,
];

function readProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isNonRetryableHttp4xxStatus(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 400 &&
    value < 500 &&
    value !== 408 &&
    value !== 429
  );
}

function hasNonRetryableHttp4xxInData(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  for (const key of ["http_status", "httpStatus", "status", "statusCode"]) {
    if (isNonRetryableHttp4xxStatus(readProperty(data, key))) return true;
  }
  const nestedError = readProperty(data, "error");
  if (typeof nestedError === "object" && nestedError !== null) {
    for (const key of ["http_status", "httpStatus", "status", "statusCode"]) {
      if (isNonRetryableHttp4xxStatus(readProperty(nestedError, key))) return true;
    }
  }
  return false;
}

function extractAcpDataDetail(data: unknown): string | undefined {
  const direct = trimmedString(data);
  if (direct !== undefined) return direct;
  if (typeof data !== "object" || data === null) return undefined;
  for (const key of ["message", "detail", "details", "reason"]) {
    const candidate = trimmedString(readProperty(data, key));
    if (candidate !== undefined) return candidate;
  }
  const nestedError = readProperty(data, "error");
  const nestedErrorString = trimmedString(nestedError);
  if (nestedErrorString !== undefined) return nestedErrorString;
  if (typeof nestedError === "object" && nestedError !== null) {
    for (const key of ["message", "detail", "details", "reason"]) {
      const candidate = trimmedString(readProperty(nestedError, key));
      if (candidate !== undefined) return candidate;
    }
  }
  return undefined;
}

function matchesNonRetryableSessionOpenText(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  return NON_RETRYABLE_SESSION_OPEN_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

function unwrapNextCause(current: unknown): unknown {
  const directCause = readProperty(current, "cause");
  if (directCause !== undefined) return directCause;
  const reason = readProperty(current, "reason");
  if (reason !== undefined) return reason;
  return undefined;
}

function extractRawFailureDetail(
  value: unknown,
  seen: Set<unknown>,
  depth: number,
): string | undefined {
  if (depth >= 16 || value == null) return undefined;
  if (typeof value === "string") return trimmedString(value);
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  try {
    if (Cause.isCause(value)) {
      return extractRawFailureDetail(Cause.squash(value), seen, depth + 1);
    }

    const tag = trimmedString(readProperty(value, "_tag"));

    if (tag !== undefined && WRAPPER_ERROR_TAGS.has(tag)) {
      const inner = extractRawFailureDetail(unwrapNextCause(value), seen, depth + 1);
      if (inner !== undefined) return inner;
      return trimmedString(readProperty(value, "message"));
    }

    if (tag === "AcpRequestError") {
      const errorMessage =
        trimmedString(readProperty(value, "errorMessage")) ??
        trimmedString(readProperty(value, "message"));
      const dataDetail = extractAcpDataDetail(readProperty(value, "data"));
      const method = trimmedString(readProperty(value, "method"));
      const code = readProperty(value, "code");
      const rawCause = readProperty(value, "cause");
      const causeMessage =
        rawCause instanceof Error ? extractRawFailureDetail(rawCause, seen, depth + 1) : undefined;
      const isGeneric =
        errorMessage === undefined || GENERIC_ACP_REQUEST_MESSAGE_PATTERN.test(errorMessage);

      if (isGeneric) {
        if (dataDetail !== undefined) return dataDetail;
        if (causeMessage !== undefined && !GENERIC_ACP_REQUEST_MESSAGE_PATTERN.test(causeMessage)) {
          return causeMessage;
        }
        if (method !== undefined) {
          return `ACP ${method} failed: ${
            errorMessage ?? (typeof code === "number" ? `error code ${code}` : "request failed")
          }`;
        }
        return errorMessage;
      }

      if (dataDetail !== undefined && !errorMessage.includes(dataDetail)) {
        return `${errorMessage}: ${dataDetail}`;
      }
      return errorMessage;
    }

    if (tag === "AcpSpawnError") {
      const base = trimmedString(readProperty(value, "message"));
      const inner = extractRawFailureDetail(readProperty(value, "cause"), seen, depth + 1);
      if (base !== undefined && inner !== undefined && !base.includes(inner)) {
        return `${base} (${inner})`;
      }
      return inner ?? base;
    }

    if (tag === "AcpProcessExitedError") {
      return trimmedString(readProperty(value, "message"));
    }

    if (tag === "AcpTransportError") {
      const detail = trimmedString(readProperty(value, "detail"));
      const method = trimmedString(readProperty(value, "method"));
      const inner = extractRawFailureDetail(readProperty(value, "cause"), seen, depth + 1);
      if (detail !== undefined) {
        if (inner !== undefined && !detail.includes(inner) && !inner.includes(detail)) {
          return `${detail}: ${inner}`;
        }
        return detail;
      }
      if (inner !== undefined) {
        return method !== undefined && !inner.includes(method)
          ? `ACP ${method} failed: ${inner}`
          : inner;
      }
      return trimmedString(readProperty(value, "message"));
    }

    if (value instanceof Error) {
      const ownMessage = trimmedString(value.message);
      if (ownMessage !== undefined) return ownMessage;
      return extractRawFailureDetail(unwrapNextCause(value), seen, depth + 1);
    }

    const inner = extractRawFailureDetail(unwrapNextCause(value), seen, depth + 1);
    if (inner !== undefined) return inner;
    return trimmedString(readProperty(value, "message"));
  } catch {
    return undefined;
  }
}

/**
 * Unwraps provider/session open error wrappers (such as `ProviderSessionOpenError`,
 * `ProviderAdapterOpenSessionError`, and generic JSON-RPC `"Internal error"` shells)
 * to surface the specific sanitized root-cause reason without leaking secrets.
 */
export function extractProviderFailureDetail(error: unknown): string | undefined {
  const detail = extractRawFailureDetail(error, new Set(), 0);
  if (detail === undefined) return undefined;
  const redacted = redactProviderFailureText(detail);
  return redacted.length > 0 ? redacted : undefined;
}

/**
 * Classifies deterministic, non-retryable provider session-open / setup failures
 * (rejected model or config option, `ECONNREFUSED`, missing binary `ENOENT`,
 * or 4xx auth/config errors excluding `408`/`429`) so callers fast-fail on attempt 1
 * instead of spawning repeated doomed retries.
 */
export function isNonRetryableSessionOpenError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: Array<unknown> = [error];

  for (let steps = 0; steps < 32 && queue.length > 0; steps += 1) {
    const current = queue.shift();
    if (current == null) continue;
    if (typeof current === "string") {
      if (matchesNonRetryableSessionOpenText(current)) return true;
      continue;
    }
    if (typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    try {
      if (Cause.isCause(current)) {
        queue.push(Cause.squash(current));
        continue;
      }

      const tag = trimmedString(readProperty(current, "_tag"));
      if (tag !== undefined && NON_RETRYABLE_PERSISTENCE_EXCLUSION_TAGS.has(tag)) {
        return false;
      }
      if (tag !== undefined && NON_RETRYABLE_PROVIDER_ERROR_TAGS.has(tag)) {
        return true;
      }

      const rawCode = readProperty(current, "code");
      if (typeof rawCode === "string" && NON_RETRYABLE_SYSTEM_ERROR_CODES.has(rawCode)) {
        return true;
      }
      for (const statusKey of ["http_status", "httpStatus", "status", "statusCode"]) {
        if (isNonRetryableHttp4xxStatus(readProperty(current, statusKey))) {
          return true;
        }
      }

      if (tag === "AcpRequestError") {
        if (typeof rawCode === "number" && NON_RETRYABLE_ACP_ERROR_CODES.has(rawCode)) {
          return true;
        }
        const method = trimmedString(readProperty(current, "method"));
        if (method !== undefined && NON_RETRYABLE_ACP_CONFIG_METHODS.has(method)) {
          return true;
        }
        const data = readProperty(current, "data");
        if (hasNonRetryableHttp4xxInData(data)) {
          return true;
        }
        if (
          matchesNonRetryableSessionOpenText(
            trimmedString(readProperty(current, "errorMessage")),
          ) ||
          matchesNonRetryableSessionOpenText(extractAcpDataDetail(data))
        ) {
          return true;
        }
      } else if (tag === "AcpTransportError") {
        if (matchesNonRetryableSessionOpenText(trimmedString(readProperty(current, "detail")))) {
          return true;
        }
      } else if (tag === "AcpProcessExitedError") {
        if (matchesNonRetryableSessionOpenText(trimmedString(readProperty(current, "stderr")))) {
          return true;
        }
      } else if (tag === undefined || !WRAPPER_ERROR_TAGS.has(tag)) {
        if (matchesNonRetryableSessionOpenText(trimmedString(readProperty(current, "message")))) {
          return true;
        }
      }

      const nextCause = readProperty(current, "cause");
      if (nextCause !== undefined) queue.push(nextCause);
      const nextReason = readProperty(current, "reason");
      if (nextReason !== undefined) queue.push(nextReason);
    } catch {
      continue;
    }
  }

  return false;
}

/** Translate known categories without exposing arbitrary provider defect text. */
function causeMessage(cause: unknown): string | undefined {
  const seen = new Set<unknown>();
  let message: string | undefined;
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause !== "object") break;
      switch ((cause as Record<string, unknown>)._tag) {
        case "ContextHandoffBudgetError":
          return new ContextHandoffBudgetError().message;
        case "ClaudeBackgroundWorkBlocksQueryReplacementError":
          return stringField(cause, "message");
        case "ContextHandoffDeliveryUncertainError":
          return "Alstead Workshop could not confirm whether conversation history reached the provider. Retry the turn to recover the session.";
        case "ProviderAdapterTurnStartError":
          message =
            "The provider could not start this turn. Retry the turn; if it keeps failing, check the provider setup and server logs.";
          break;
        case "ProviderAdapterEventStreamError":
          message =
            "The provider event stream closed unexpectedly. Retry the turn; if it keeps failing, check the provider and server logs.";
          break;
        case "ProviderAdapterOpenSessionError":
          message =
            "The provider session could not be opened. Check that the provider is installed and signed in, then retry the turn.";
          break;
        case "ProviderAdapterResumeThreadError":
          message =
            "The provider conversation could not be resumed. Retry the turn; if it keeps failing, check the provider and server logs.";
          break;
      }
      cause = (cause as Record<string, unknown>).cause;
    } catch {
      break;
    }
  }
  return message;
}

function stringField(value: unknown, key: "message" | "code"): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? "";
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function replaceUnsafeControlCharacters(value: string): string {
  const sanitized: Array<string> = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized.push(
      codePoint <= 0x08 ||
        (codePoint >= 0x0b && codePoint <= 0x0c) ||
        (codePoint >= 0x0e && codePoint <= 0x1f) ||
        codePoint === 0x7f
        ? " "
        : character,
    );
  }
  return sanitized.join("");
}

/** Removes common credential forms before provider text crosses a transport boundary. */
function redactProviderFailureText(value: string): string {
  return replaceUnsafeControlCharacters(value)
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(
      /(["'](?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      "$1[REDACTED]$2",
    )
    .replace(
      /(\b(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
    .trim();
}

function boundedText(value: string, maxLength: number): string {
  const redacted = redactProviderFailureText(value);
  if (redacted.length <= maxLength) return redacted;
  let end = Math.max(0, maxLength - 1);
  const finalCodeUnit = redacted.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return `${redacted.slice(0, end)}…`;
}

export function makeProviderFailure(input: {
  readonly cause?: unknown;
  readonly message?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
}): OrchestrationV2ProviderFailure {
  const rawMessage = input.message ?? causeMessage(input.cause) ?? DEFAULT_PROVIDER_FAILURE_MESSAGE;
  const message = boundedText(rawMessage, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const rawCode = input.code ?? stringField(input.cause, "code") ?? null;
  const code =
    rawCode === null ? null : boundedText(rawCode, MAX_PROVIDER_FAILURE_CODE_LENGTH) || null;

  return {
    class: input.class ?? "unknown",
    message: message || DEFAULT_PROVIDER_FAILURE_MESSAGE,
    code,
    retryable: input.retryable ?? null,
    ...(input.class === "usage_limit" &&
    input.resetAt != null &&
    Number.isFinite(Date.parse(input.resetAt))
      ? { resetAt: DateTime.formatIso(DateTime.makeUnsafe(input.resetAt)) }
      : {}),
  };
}

export function makeProviderFailureTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry?: OrchestrationV2ProviderRetry;
  readonly retryStartedAt?: DateTime.Utc;
  readonly occurredAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: "failed",
    title: input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error",
    startedAt: input.retryStartedAt ?? input.occurredAt,
    completedAt: input.occurredAt,
    updatedAt: input.occurredAt,
    type: "error",
    failure: input.failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}

export function makeProviderRetryTurnItem(input: {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly status: Extract<
    OrchestrationV2TurnItem["status"],
    "running" | "completed" | "failed" | "interrupted" | "cancelled"
  >;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  const completed = input.status !== "running";
  let title = "Provider retry";
  if (input.status === "completed") {
    title = "Provider recovered";
  } else if (input.status === "failed") {
    title = input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error";
  } else if (input.status === "interrupted" || input.status === "cancelled") {
    title = "Provider retry stopped";
  }
  return {
    id: IdAllocator.derive.turnItemFromProviderItem({
      driver: input.driver,
      nativeItemId: `terminal-failure:${input.providerTurnId}`,
    }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: input.status,
    title,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
    type: "error",
    failure: input.failure,
    retry: input.retry,
  };
}
