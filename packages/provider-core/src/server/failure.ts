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
} from "@alstead/contracts";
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
    .replace(/\b(?:ghp|gho)_[A-Za-z0-9]{16,}\b/gu, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/gu, "[REDACTED]")
    .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/gu, "[REDACTED]")
    .replace(/\bxai-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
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

export type ProviderFailureCategory =
  | "rate_limit"
  | "auth_required"
  | "validation"
  | "timeout"
  | "transport"
  | "provider_error"
  | "unknown";

export interface ClassifyProviderFailureDefaults {
  readonly message?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass | undefined;
  readonly retryable?: boolean | null | undefined;
  readonly resetAt?: string | null | undefined;
  /** Override current epoch ms for deterministic `Retry-After` computation in tests. */
  readonly nowMs?: number | undefined;
}

export interface ClassifiedProviderFailure {
  readonly category: ProviderFailureCategory;
  readonly failureClass: OrchestrationV2ProviderFailureClass;
  readonly authRequired: boolean;
  readonly retryable: boolean;
  readonly message: string;
  readonly code: string | null;
  readonly resetAt: string | null;
  readonly failure: OrchestrationV2ProviderFailure;
}

const TRANSIENT_SYSTEM_ERROR_CODES = new Set<string>([
  "ECONNRESET",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
]);

const TIMEOUT_SYSTEM_ERROR_CODES = new Set<string>([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const VALIDATION_ACP_ERROR_CODES = new Set<number>([-32600, -32601, -32602, -32002]);
const RATE_LIMIT_ACP_ERROR_CODES = new Set<number>([-31001]);

const RATE_LIMIT_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\brate[_\s-]?limit(?:ed|ing|\s+exceeded)?\b/iu,
  /\busage[_\s-]?limit\b/iu,
  /\btoo\s+many\s+requests\b/iu,
  /\bquota\s+exceeded\b/iu,
  /\bresource[_\s-]?exhausted\b/iu,
  /\bcredits?\s+(?:exhausted|depleted)\b/iu,
  /\b(?:http|status)\s*[:=]?\s*429\b/iu,
];

const AUTH_FAILURE_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http|status)\s*[:=]?\s*(?:401|403)\b/iu,
  /\b(?:401\s+unauthorized|403\s+forbidden)\b/iu,
  /\b(?:unauthorized|forbidden)\b/iu,
  /\binvalid[_\s-]?api[_\s-]?key\b/iu,
  /\bapi[_\s-]?key\b[^.\n]{0,40}\b(?:invalid|missing|expired|revoked|not\s+set|required)\b/iu,
  /\bmissing\s+api[_\s-]?key\b/iu,
  /\bauthentication\s+(?:failed|required|error)\b/iu,
  /\b(?:not\s+authenticated|not\s+logged\s+in|login\s+required|invalid\s+credentials|expired\s+token|invalid\s+token)\b/iu,
  /\b(?:api|http|auth(?:entication|orization)?|credential|token|account|login|oauth)\b[^.\n]{0,40}\b(?:permission[_\s-]?denied|access\s+denied)\b/iu,
  /\b(?:permission[_\s-]?denied|access\s+denied)\b[^.\n]{0,40}\b(?:api|http|auth(?:entication|orization)?|credential|token|account|login|oauth)\b/iu,
  /did not advertise configured authentication method/iu,
];

const ECONNREFUSED_TEXT_PATTERN = /\bECONNREFUSED\b|connection\s+refused/iu;

const VALIDATION_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http|status)\s*[:=]?\s*(?:400|404|405|422)\b/iu,
  /\b(?:400\s+bad\s+request|404\s+not\s+found|422\s+unprocessable)\b/iu,
  /\b(?:invalid|unknown|unsupported|unavailable|unrecognized)\s+model\b/iu,
  /\bmodel\b[^.\n]{0,80}\b(?:not found|does not exist|is not available|is not supported|not supported|unavailable|rejected|invalid)\b/iu,
  /invalid value\b[^.\n]{0,120}\bfor session config option\b/iu,
  /\b(?:session\/set_config_option|set_config_option|config option)\b[^.\n]{0,80}\b(?:rejected|invalid|unsupported|not found|failed)\b/iu,
  /\b(?:invalid[_\s-]?request[_\s-]?error|context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|validation[_\s-]?error)\b/iu,
  /\b(?:ENOENT|EACCES|ENOEXEC)\b|no such file or directory|command not found/iu,
];

const TIMEOUT_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http|status)\s*[:=]?\s*(?:408|504)\b/iu,
  /\btimed?\s*out\b/iu,
  /\btimeout\b/iu,
  /\bdeadline\s+exceeded\b/iu,
];

const TRANSPORT_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http|status)\s*[:=]?\s*5\d{2}\b/iu,
  /\b(?:500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable)\b/iu,
  /\bconnection\s+(?:closed|reset|lost|dropped|terminated|refused)\b/iu,
  /\bsocket\s+hang\s+up\b/iu,
  /\b(?:broken\s+pipe|network\s+error|fetch\s+failed|unexpected\s+eof|stream\s+closed)\b/iu,
  /\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN)\b/u,
];

function parseIsoTimestamp(value: unknown, nowMs: number): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Treat small numbers (< 1e11) as epoch seconds, larger numbers as epoch ms.
    const ms = value < 1e11 ? value * 1_000 : value;
    if (Number.isFinite(ms)) {
      return DateTime.formatIso(DateTime.makeUnsafe(ms));
    }
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    // Epoch timestamp if >= 1e9, otherwise relative seconds (HTTP Retry-After).
    const ms =
      numeric >= 1e9 ? (numeric < 1e11 ? numeric * 1_000 : numeric) : nowMs + numeric * 1_000;
    return DateTime.formatIso(DateTime.makeUnsafe(ms));
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return DateTime.formatIso(DateTime.makeUnsafe(parsed));
  }
  return null;
}

function readHeaderValue(headers: unknown, targetLower: string): string | undefined {
  if (headers == null || typeof headers !== "object") {
    return undefined;
  }
  if ("get" in headers && typeof (headers as { get?: unknown }).get === "function") {
    try {
      const value = (headers as { get(name: string): unknown }).get(targetLower);
      return trimmedString(value);
    } catch {
      return undefined;
    }
  }
  try {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === targetLower) {
        if (Array.isArray(value)) {
          return trimmedString(value[0]);
        }
        return trimmedString(value);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractRetryAfterFromText(text: string, nowMs: number): string | null {
  const isoMatch =
    /\b(?:resets?\s+at|retry\s+after|try\s+again\s+at)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T[^\s,;)]+)/iu.exec(
      text,
    );
  if (isoMatch?.[1]) {
    const parsed = parseIsoTimestamp(isoMatch[1], nowMs);
    if (parsed !== null) return parsed;
  }
  const relativeMatch =
    /\b(?:retry[- ]?after|try\s+again\s+in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/iu.exec(
      text,
    );
  if (relativeMatch?.[1] && relativeMatch[2]) {
    const amount = Number(relativeMatch[1]);
    const unit = relativeMatch[2].toLowerCase();
    if (Number.isFinite(amount) && amount >= 0) {
      const multiplier =
        unit.startsWith("ms") || unit.startsWith("millisecond")
          ? 1
          : unit.startsWith("m")
            ? 60_000
            : 1_000;
      return DateTime.formatIso(DateTime.makeUnsafe(nowMs + Math.round(amount * multiplier)));
    }
  }
  return null;
}

function readPositiveIntegerStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    if (parsed >= 100 && parsed <= 599) return parsed;
  }
  return undefined;
}

/**
 * Classifies an arbitrary provider error/cause into a canonical taxonomy
 * (rate limit, auth required, validation/invalid model, timeout, transport,
 * or provider error) while preserving contract-compatible `OrchestrationV2ProviderFailure`.
 */
export function classifyProviderFailure(
  cause: unknown,
  defaults?: ClassifyProviderFailureDefaults,
): ClassifiedProviderFailure {
  const nowMs = defaults?.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const seen = new Set<unknown>();
  const queue: Array<unknown> = cause === undefined ? [] : [cause];

  let httpStatus: number | undefined;
  let acpCode: number | undefined;
  let systemCode: string | undefined;
  let extractedCode: string | undefined;
  let resetAt: string | null =
    defaults?.resetAt != null ? parseIsoTimestamp(defaults.resetAt, nowMs) : null;
  let hasTimeoutTag = false;
  let hasTransportTag = false;
  let hasValidationTag = false;
  const textFragments: Array<string> = [];

  const pushText = (value: unknown) => {
    const text = trimmedString(value);
    if (text !== undefined) {
      textFragments.push(text);
    }
  };

  if (defaults?.message) {
    pushText(defaults.message);
  }
  const unwrappedDetail = extractProviderFailureDetail(cause);
  if (unwrappedDetail) {
    pushText(unwrappedDetail);
  }

  for (let steps = 0; steps < 32 && queue.length > 0; steps += 1) {
    const current = queue.shift();
    if (current == null) continue;
    if (typeof current === "string") {
      pushText(current);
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
      if (tag === "TimeoutException" || tag === "TimeoutError" || tag === "ProcessTimeoutError") {
        hasTimeoutTag = true;
      }
      if (
        tag === "AcpTransportError" ||
        tag === "AcpProcessExitedError" ||
        tag === "ProviderAdapterEventStreamError"
      ) {
        hasTransportTag = true;
      }
      if (
        tag === "ContextHandoffBudgetError" ||
        tag === "ProviderSetupError" ||
        tag === "ProviderAdapterProtocolError"
      ) {
        hasValidationTag = true;
      }

      for (const statusKey of ["http_status", "httpStatus", "status", "statusCode"]) {
        if (httpStatus === undefined) {
          httpStatus = readPositiveIntegerStatus(readProperty(current, statusKey));
        }
      }

      const rawCode = readProperty(current, "code");
      if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
        if (tag === "AcpRequestError" || rawCode < 0) {
          acpCode ??= rawCode;
        }
        extractedCode ??= String(rawCode);
      } else if (typeof rawCode === "string" && rawCode.trim().length > 0) {
        const trimmedCode = rawCode.trim();
        if (
          TIMEOUT_SYSTEM_ERROR_CODES.has(trimmedCode) ||
          TRANSIENT_SYSTEM_ERROR_CODES.has(trimmedCode) ||
          NON_RETRYABLE_SYSTEM_ERROR_CODES.has(trimmedCode)
        ) {
          systemCode ??= trimmedCode;
        }
        extractedCode ??= trimmedCode;
      }

      if (resetAt === null) {
        for (const resetKey of ["resetAt", "reset_at", "retryAt", "retry_at"]) {
          const parsed = parseIsoTimestamp(readProperty(current, resetKey), nowMs);
          if (parsed !== null) {
            resetAt = parsed;
            break;
          }
        }
      }
      if (resetAt === null) {
        const retryAfterMs =
          readProperty(current, "retryAfterMs") ?? readProperty(current, "retry_after_ms");
        if (
          typeof retryAfterMs === "number" &&
          Number.isFinite(retryAfterMs) &&
          retryAfterMs >= 0
        ) {
          resetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + Math.round(retryAfterMs)));
        }
      }
      if (resetAt === null) {
        const retryAfter =
          readProperty(current, "retryAfter") ?? readProperty(current, "retry_after");
        if (retryAfter !== undefined) {
          resetAt = parseIsoTimestamp(retryAfter, nowMs);
        }
      }
      if (resetAt === null) {
        const headers = readProperty(current, "headers");
        const retryAfterHeader =
          readHeaderValue(headers, "retry-after") ??
          readHeaderValue(headers, "x-ratelimit-reset") ??
          readHeaderValue(headers, "anthropic-ratelimit-requests-reset");
        if (retryAfterHeader !== undefined) {
          resetAt = parseIsoTimestamp(retryAfterHeader, nowMs);
        }
      }

      pushText(readProperty(current, "errorMessage"));
      pushText(readProperty(current, "detail"));
      pushText(readProperty(current, "stderr"));
      if (tag === undefined || !WRAPPER_ERROR_TAGS.has(tag)) {
        pushText(readProperty(current, "message"));
      }

      for (const nestedKey of ["cause", "reason", "response", "data", "error", "body"]) {
        const nested = readProperty(current, nestedKey);
        if (nested !== undefined && nested !== current) {
          queue.push(nested);
        }
      }
    } catch {
      continue;
    }
  }

  const combinedText = textFragments.join("\n");
  if (httpStatus === undefined && combinedText.length > 0) {
    const statusMatch = /\b(?:http|status)\s*[:=]?\s*(\d{3})\b/iu.exec(combinedText);
    if (statusMatch?.[1]) {
      httpStatus = readPositiveIntegerStatus(statusMatch[1]);
    }
  }
  if (resetAt === null && combinedText.length > 0) {
    resetAt = extractRetryAfterFromText(combinedText, nowMs);
  }

  const matchesAny = (patterns: ReadonlyArray<RegExp>) =>
    combinedText.length > 0 && patterns.some((pattern) => pattern.test(combinedText));

  let category: ProviderFailureCategory;
  let failureClass: OrchestrationV2ProviderFailureClass;
  let authRequired = false;
  let retryable: boolean;

  if (
    defaults?.class === "usage_limit" ||
    httpStatus === 429 ||
    (acpCode !== undefined && RATE_LIMIT_ACP_ERROR_CODES.has(acpCode)) ||
    matchesAny(RATE_LIMIT_TEXT_PATTERNS)
  ) {
    category = "rate_limit";
    failureClass = "usage_limit";
    retryable = defaults?.retryable ?? true;
  } else if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    acpCode === -32000 ||
    defaults?.class === "permission_error" ||
    matchesAny(AUTH_FAILURE_TEXT_PATTERNS)
  ) {
    category = "auth_required";
    failureClass = "permission_error";
    authRequired = true;
    retryable = defaults?.retryable ?? false;
  } else if (
    hasValidationTag ||
    defaults?.class === "validation_error" ||
    (httpStatus !== undefined && isNonRetryableHttp4xxStatus(httpStatus)) ||
    (acpCode !== undefined && VALIDATION_ACP_ERROR_CODES.has(acpCode)) ||
    (systemCode !== undefined &&
      NON_RETRYABLE_SYSTEM_ERROR_CODES.has(systemCode) &&
      systemCode !== "ECONNREFUSED") ||
    matchesAny(VALIDATION_TEXT_PATTERNS)
  ) {
    category = "validation";
    failureClass = "validation_error";
    retryable = defaults?.retryable ?? false;
  } else if (
    hasTimeoutTag ||
    httpStatus === 408 ||
    httpStatus === 504 ||
    (systemCode !== undefined && TIMEOUT_SYSTEM_ERROR_CODES.has(systemCode)) ||
    matchesAny(TIMEOUT_TEXT_PATTERNS)
  ) {
    category = "timeout";
    failureClass = "transport_error";
    retryable = defaults?.retryable ?? true;
  } else if (
    hasTransportTag ||
    defaults?.class === "transport_error" ||
    (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) ||
    systemCode === "ECONNREFUSED" ||
    (systemCode !== undefined && TRANSIENT_SYSTEM_ERROR_CODES.has(systemCode)) ||
    matchesAny(TRANSPORT_TEXT_PATTERNS)
  ) {
    category = "transport";
    failureClass = "transport_error";
    const isConnectionRefused =
      systemCode === "ECONNREFUSED" || ECONNREFUSED_TEXT_PATTERN.test(combinedText);
    retryable = defaults?.retryable ?? (isConnectionRefused ? false : true);
  } else {
    failureClass = defaults?.class ?? "provider_error";
    category = failureClass === "unknown" ? "unknown" : "provider_error";
    retryable = defaults?.retryable ?? false;
  }

  const resolvedCode =
    defaults?.code !== undefined
      ? defaults.code
      : (extractedCode ??
        (httpStatus !== undefined ? String(httpStatus) : authRequired ? "auth_required" : null));

  const resolvedMessage =
    defaults?.message ?? unwrappedDetail ?? causeMessage(cause) ?? DEFAULT_PROVIDER_FAILURE_MESSAGE;

  const failure = makeProviderFailure({
    cause,
    message: resolvedMessage,
    code: resolvedCode,
    class: failureClass,
    retryable,
    ...(failureClass === "usage_limit" && resetAt !== null ? { resetAt } : {}),
  });

  return {
    category,
    failureClass: failure.class,
    authRequired,
    retryable: failure.retryable ?? retryable,
    message: failure.message,
    code: failure.code,
    resetAt: failure.resetAt ?? resetAt,
    failure,
  };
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
