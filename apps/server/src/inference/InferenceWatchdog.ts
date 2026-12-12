import type { DeltaChannel } from "./inferenceUsage.ts";

/** Why the gateway stopped a reply: it repeated itself, only thought, went quiet, or hit the hard max-duration ceiling. */
export type WatchdogReason = "loop" | "reasoning-limit" | "idle" | "max-duration";

// A loop is an exact repeat: a unit of 64-1024 characters (a shorter one is counted as its
// smallest multiple of 64) back to back at least 8 times and over at least 4 KiB, seen at two
// checks in a row. Checks run each time a channel grows by 1 KiB, over its last 16 KiB.
const WINDOW_CHARS = 16 * 1024;
const CHECK_EVERY_CHARS = 1024;
const MIN_UNIT = 64;
const MAX_UNIT = 1024;
const MIN_REPEATS = 8;
const MIN_SPAN = 4 * 1024;
const PROBE_CHARS = 64;
// Without an answer or a tool call, this much reasoning is a model thinking in circles.
const DEFAULT_REASONING_LIMIT_CHARS = 128 * 1024;
// Ahead of the first generated text a long prompt may still be prefilling.
export const FIRST_CONTENT_TIMEOUT_MS = 300_000;
// Ollama sends a tool call only once it is complete, so a model writing a large file on slow
// hardware is silent for minutes mid-reply; loops and endless reasoning are caught by content.
export const IDLE_TIMEOUT_MS = 300_000;
/** Default idle timeout before a silent run is declared stalled (15 minutes). */
export const DEFAULT_RUN_IDLE_TIMEOUT_MS = 15 * 60 * 1_000;
/** Default hard wall-clock ceiling for any single run, even with heartbeats (2 hours). */
export const DEFAULT_RUN_MAX_DURATION_MS = 2 * 60 * 60 * 1_000;

export type StalledRunReason = "idle-timeout" | "max-duration";

export interface StalledRunEvent {
  readonly runId?: string | undefined;
  readonly reason: StalledRunReason;
  readonly idleMs: number;
  readonly elapsedMs: number;
  readonly message: string;
}

export interface StalledRunClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface StalledRunWatchdogOptions {
  readonly runId?: string;
  /** Maximum silence between stream deltas/heartbeats before failing the run (default: 15m). */
  readonly idleTimeoutMs?: number;
  /**
   * Hard ceiling on total run duration regardless of heartbeats (default: 2h).
   * Pass `null` to disable the hard ceiling.
   */
  readonly maxDurationMs?: number | null;
  /** Invoked at most once when the run stalls or hits its hard max-duration ceiling. */
  readonly onTimeout: (event: StalledRunEvent) => void;
  /** Optional timer/clock hooks for deterministic tests (defaults to global clock/timers). */
  readonly clock?: Partial<StalledRunClock>;
}

export interface RunActivitySnapshot {
  readonly startedAt: number;
  readonly lastActivityAt: number;
  readonly elapsedMs: number;
  readonly idleMs: number;
  readonly timedOut: boolean;
  readonly stopped: boolean;
}

export interface RunActivityWatchdog {
  /** Records stream/heartbeat activity and resets the idle timer while armed. */
  readonly heartbeat: () => void;
  /** Alias for `heartbeat()` when feeding stream/tool/reasoning progress. */
  readonly touch: () => void;
  /** Disarms all timers and prevents future timeout callbacks (idempotent). */
  readonly stop: () => void;
  /** True once stopped or timed out. */
  readonly isStopped: () => boolean;
  /** Returns the fired timeout event, or `undefined` if still healthy/stopped cleanly. */
  readonly getTimeoutEvent: () => StalledRunEvent | undefined;
  /** Current elapsed and idle durations relative to the watchdog clock. */
  readonly getSnapshot: () => RunActivitySnapshot;
}

function formatIdleDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))}s`;
  return `${Math.round(ms / 60_000)}m`;
}

function formatCeilingDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))}s`;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  return `${Math.round(ms / 60_000)}m`;
}

function assertPositiveDuration(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number of milliseconds.`);
  }
}

function maybeUnref(handle: ReturnType<typeof setTimeout>): void {
  if (
    typeof handle === "object" &&
    handle !== null &&
    "unref" in handle &&
    typeof handle.unref === "function"
  ) {
    handle.unref();
  }
}

/**
 * Reusable stalled-run watchdog that bounds both stream/heartbeat silence and
 * total run wall-clock duration so zombie runs transition cleanly instead of
 * staying `"running"` indefinitely.
 */
export function createStalledRunWatchdog(options: StalledRunWatchdogOptions): RunActivityWatchdog {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_RUN_IDLE_TIMEOUT_MS;
  assertPositiveDuration("idleTimeoutMs", idleTimeoutMs);

  const maxDurationMs =
    options.maxDurationMs === undefined ? DEFAULT_RUN_MAX_DURATION_MS : options.maxDurationMs;
  if (maxDurationMs !== null) {
    assertPositiveDuration("maxDurationMs", maxDurationMs);
  }

  // @effect-diagnostics-next-line globalDate:off - synchronous watchdog accepts an injected clock and falls back to wall-clock time outside Effect.
  const now = options.clock?.now ?? (() => Date.now());
  const scheduleTimer =
    // @effect-diagnostics-next-line globalTimers:off - synchronous watchdog accepts an injected timer adapter and falls back to host timers outside Effect.
    options.clock?.setTimeout ?? ((callback, ms) => globalThis.setTimeout(callback, ms));
  const cancelTimer = options.clock?.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));

  const startedAt = now();
  let lastActivityAt = startedAt;
  let stopped = false;
  let timeoutEvent: StalledRunEvent | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxDurationTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (idleTimer !== undefined) {
      cancelTimer(idleTimer);
      idleTimer = undefined;
    }
    if (maxDurationTimer !== undefined) {
      cancelTimer(maxDurationTimer);
      maxDurationTimer = undefined;
    }
  };

  const fire = (reason: StalledRunReason) => {
    if (stopped) return;
    stopped = true;
    clearTimers();
    const firedAt = now();
    const elapsedMs = Math.max(0, firedAt - startedAt);
    const idleMs = Math.max(0, firedAt - lastActivityAt);
    const message =
      reason === "idle-timeout"
        ? `Run timed out after ${formatIdleDuration(idleTimeoutMs)} with no stream/heartbeat activity`
        : `Run timed out after reaching maximum duration of ${formatCeilingDuration(maxDurationMs ?? elapsedMs)}`;
    const event: StalledRunEvent = {
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      reason,
      idleMs,
      elapsedMs,
      message,
    };
    timeoutEvent = event;
    options.onTimeout(event);
  };

  const armIdleTimer = () => {
    if (idleTimer !== undefined) {
      cancelTimer(idleTimer);
      idleTimer = undefined;
    }
    if (stopped) return;
    idleTimer = scheduleTimer(() => fire("idle-timeout"), idleTimeoutMs);
    maybeUnref(idleTimer);
  };

  armIdleTimer();
  if (maxDurationMs !== null) {
    maxDurationTimer = scheduleTimer(() => fire("max-duration"), maxDurationMs);
    maybeUnref(maxDurationTimer);
  }

  const heartbeat = () => {
    if (stopped) return;
    lastActivityAt = now();
    armIdleTimer();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimers();
  };

  return {
    heartbeat,
    touch: heartbeat,
    stop,
    isStopped: () => stopped,
    getTimeoutEvent: () => timeoutEvent,
    getSnapshot: () => {
      const current = now();
      return {
        startedAt,
        lastActivityAt,
        elapsedMs: Math.max(0, current - startedAt),
        idleMs: Math.max(0, current - lastActivityAt),
        timedOut: timeoutEvent !== undefined,
        stopped,
      };
    },
  };
}

/** Whether `text` ends in one unit repeated back to back over the loop thresholds. */
export function endsInLoop(text: string): boolean {
  const length = text.length;
  if (length < MIN_SPAN) return false;
  const probe = text.slice(length - PROBE_CHARS);
  const previous = text.lastIndexOf(probe, length - PROBE_CHARS - 1);
  if (previous < 0) return false;
  const period = length - PROBE_CHARS - previous;
  const unit = period < MIN_UNIT ? period * Math.ceil(MIN_UNIT / period) : period;
  if (unit > MAX_UNIT) return false;
  const span = Math.max(unit * MIN_REPEATS, MIN_SPAN);
  if (span > length) return false;
  for (let index = length - span + unit; index < length; index++) {
    if (text.charCodeAt(index) !== text.charCodeAt(index - unit)) return false;
  }
  return true;
}

export interface InferenceWatchdog {
  /** Feeds one piece of generated text; returns why to stop, once there is a reason. */
  readonly onDelta: (channel: DeltaChannel, text: string) => WatchdogReason | undefined;
}

/** Tool arguments are never checked for loops: generated files may legitimately repeat text. */
export function makeInferenceWatchdog(options?: {
  readonly reasoningLimitChars?: number;
}): InferenceWatchdog {
  const reasoningLimit = options?.reasoningLimitChars ?? DEFAULT_REASONING_LIMIT_CHARS;
  const windows = { answer: "", reasoning: "" };
  const grown = { answer: 0, reasoning: 0 };
  const suspected = { answer: false, reasoning: false };
  let reasoningChars = 0;
  let answered = false;

  const check = (channel: "answer" | "reasoning", text: string): boolean => {
    const next = windows[channel] + text;
    windows[channel] = next.length > WINDOW_CHARS ? next.slice(next.length - WINDOW_CHARS) : next;
    grown[channel] += text.length;
    if (grown[channel] < CHECK_EVERY_CHARS) return false;
    grown[channel] = 0;
    const looping = endsInLoop(windows[channel]);
    const confirmed = looping && suspected[channel];
    suspected[channel] = looping;
    return confirmed;
  };

  return {
    onDelta: (channel, text) => {
      if (channel === "tool") {
        answered = true;
        return undefined;
      }
      if (channel === "answer") answered = true;
      else reasoningChars += text.length;
      if (check(channel, text)) return "loop";
      return !answered && reasoningChars > reasoningLimit ? "reasoning-limit" : undefined;
    },
  };
}
