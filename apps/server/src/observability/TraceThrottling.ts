import type { TraceRecord, TraceSink } from "@alstead/shared/observability";

/**
 * Default duration threshold above which non-error spans are written to
 * `server.trace.ndjson` when verbose tracing is disabled (`PERF-003`).
 */
export const DEFAULT_SLOW_SPAN_THRESHOLD_MS = 250;

export interface TraceThrottlePolicy {
  readonly verbose: boolean;
  readonly slowSpanThresholdMs: number;
}

export function isTraceVerboseEnv(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function parseSlowSpanThresholdMs(value: string | undefined): number {
  if (value === undefined) {
    return DEFAULT_SLOW_SPAN_THRESHOLD_MS;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return DEFAULT_SLOW_SPAN_THRESHOLD_MS;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_SLOW_SPAN_THRESHOLD_MS;
  }
  return parsed;
}

export function resolveTraceThrottlePolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TraceThrottlePolicy {
  return {
    verbose: isTraceVerboseEnv(env["ALSTEAD_TRACE_VERBOSE"]),
    slowSpanThresholdMs: parseSlowSpanThresholdMs(env["ALSTEAD_TRACE_SLOW_MS"]),
  };
}

function isOtlpErrorStatusCode(code: string | undefined): boolean {
  if (code === undefined) {
    return false;
  }
  const normalized = code.trim().toUpperCase();
  return normalized === "2" || normalized === "ERROR" || normalized === "STATUS_CODE_ERROR";
}

export function isErrorTraceRecord(record: TraceRecord): boolean {
  if (record.type === "effect-span") {
    if (record.exit._tag !== "Success") {
      return true;
    }
  } else if (isOtlpErrorStatusCode(record.status?.code)) {
    return true;
  }

  if (record.attributes["error"] === true) {
    return true;
  }

  const otelStatusCode = record.attributes["otel.status_code"];
  if (typeof otelStatusCode === "string" && isOtlpErrorStatusCode(otelStatusCode)) {
    return true;
  }

  return false;
}

export function shouldExportTraceRecord(record: TraceRecord, policy: TraceThrottlePolicy): boolean {
  if (policy.verbose) {
    return true;
  }
  if (isErrorTraceRecord(record)) {
    return true;
  }
  return Number.isFinite(record.durationMs) && record.durationMs > policy.slowSpanThresholdMs;
}

/**
 * Wraps a `TraceSink` so `server.trace.ndjson` only persists error/failed spans
 * and slow spans exceeding `policy.slowSpanThresholdMs` unless `policy.verbose`
 * is enabled. Uses an arrow function for `push` because `makeLocalFileTracer`
 * passes `sink.push` unbound.
 */
export function makeThrottledTraceSink(sink: TraceSink, policy: TraceThrottlePolicy): TraceSink {
  if (policy.verbose) {
    return sink;
  }
  return {
    filePath: sink.filePath,
    shouldPushSpan: (durationMs, failed, attributes) => {
      if (
        sink.shouldPushSpan !== undefined &&
        !sink.shouldPushSpan(durationMs, failed, attributes)
      ) {
        return false;
      }
      if (failed) {
        return true;
      }
      if (attributes.get("error") === true) {
        return true;
      }
      const otelStatusCode = attributes.get("otel.status_code");
      if (typeof otelStatusCode === "string" && isOtlpErrorStatusCode(otelStatusCode)) {
        return true;
      }
      return Number.isFinite(durationMs) && durationMs > policy.slowSpanThresholdMs;
    },
    push: (record) => {
      if (shouldExportTraceRecord(record, policy)) {
        sink.push(record);
      }
    },
    flush: sink.flush,
    close: () => sink.close(),
  };
}
