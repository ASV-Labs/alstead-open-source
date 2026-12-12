// @effect-diagnostics globalDate:off - Runs in the isolated guest preload outside an Effect runtime.

export type CapturedPreviewErrorKind = "runtime" | "unhandled-rejection";

export interface CapturedPreviewErrorPayload {
  readonly kind: CapturedPreviewErrorKind;
  readonly message: string;
  readonly sourceUrl?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly stack?: string | undefined;
  readonly timestamp: number;
}

export interface PreviewErrorWindowTarget {
  addEventListener(type: "error" | "unhandledrejection", listener: (event: unknown) => void): void;
  removeEventListener(
    type: "error" | "unhandledrejection",
    listener: (event: unknown) => void,
  ): void;
}

export interface InstallPreviewErrorCaptureOptions {
  readonly maxEventsPerWindow?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export const MAX_CAPTURED_MESSAGE_CHARS = 2_000;
export const MAX_CAPTURED_STACK_CHARS = 4_000;
export const MAX_CAPTURED_URL_CHARS = 500;
export const DEFAULT_MAX_EVENTS_PER_WINDOW = 30;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 5_000;

function safeBoundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function safePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : undefined;
}

function safeReadProperty(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null) return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeDescribeUnknown(value: unknown, maxLength: number): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return safeBoundedString(value, maxLength);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return safeBoundedString(String(value), maxLength);
  }
  const message = safeBoundedString(safeReadProperty(value, "message"), maxLength);
  if (message) {
    const name = safeBoundedString(safeReadProperty(value, "name"), 120);
    if (name && !message.startsWith(`${name}:`)) {
      return safeBoundedString(`${name}: ${message}`, maxLength);
    }
    return message;
  }
  try {
    return safeBoundedString(String(value), maxLength);
  } catch {
    return undefined;
  }
}

export function extractRuntimeErrorPayload(
  event: unknown,
  timestamp: number,
): CapturedPreviewErrorPayload | null {
  const errObj = safeReadProperty(event, "error");
  const message =
    safeBoundedString(safeReadProperty(event, "message"), MAX_CAPTURED_MESSAGE_CHARS) ??
    safeDescribeUnknown(errObj, MAX_CAPTURED_MESSAGE_CHARS);
  if (!message) return null;

  const sourceUrl = safeBoundedString(safeReadProperty(event, "filename"), MAX_CAPTURED_URL_CHARS);
  const line = safePositiveInt(safeReadProperty(event, "lineno"));
  const column = safePositiveInt(safeReadProperty(event, "colno"));
  const stack = safeBoundedString(safeReadProperty(errObj, "stack"), MAX_CAPTURED_STACK_CHARS);

  return {
    kind: "runtime",
    message,
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(stack !== undefined ? { stack } : {}),
    timestamp,
  };
}

export function extractUnhandledRejectionPayload(
  event: unknown,
  timestamp: number,
): CapturedPreviewErrorPayload | null {
  const reason = safeReadProperty(event, "reason");
  const message =
    safeDescribeUnknown(reason, MAX_CAPTURED_MESSAGE_CHARS) ?? "Unhandled promise rejection";
  const stack = safeBoundedString(safeReadProperty(reason, "stack"), MAX_CAPTURED_STACK_CHARS);

  return {
    kind: "unhandled-rejection",
    message,
    ...(stack !== undefined ? { stack } : {}),
    timestamp,
  };
}

/**
 * Attaches read-only `error` and `unhandledrejection` listeners in the isolated
 * preload world (`contextIsolation: true`). Never mutates guest globals or
 * forwards live object references across IPC.
 */
export function installPreviewErrorCapture(
  target: PreviewErrorWindowTarget,
  onError: (payload: CapturedPreviewErrorPayload) => void,
  options?: InstallPreviewErrorCaptureOptions,
): () => void {
  const maxEvents = options?.maxEventsPerWindow ?? DEFAULT_MAX_EVENTS_PER_WINDOW;
  const windowMs = options?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const now = options?.now ?? (() => Date.now());
  const timestamps: number[] = [];

  const emitIfAllowed = (payload: CapturedPreviewErrorPayload | null): void => {
    if (!payload) return;
    const cutoff = payload.timestamp - windowMs;
    while (timestamps.length > 0 && timestamps[0]! <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= maxEvents) return;
    timestamps.push(payload.timestamp);
    try {
      onError(payload);
    } catch {
      // Never let host IPC failures disrupt the preview guest.
    }
  };

  const handleError = (event: unknown): void => {
    emitIfAllowed(extractRuntimeErrorPayload(event, now()));
  };

  const handleRejection = (event: unknown): void => {
    emitIfAllowed(extractUnhandledRejectionPayload(event, now()));
  };

  target.addEventListener("error", handleError);
  target.addEventListener("unhandledrejection", handleRejection);

  return () => {
    target.removeEventListener("error", handleError);
    target.removeEventListener("unhandledrejection", handleRejection);
  };
}
