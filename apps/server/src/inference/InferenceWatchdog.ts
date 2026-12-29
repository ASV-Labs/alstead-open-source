import type { DeltaChannel } from "./inferenceUsage.ts";

/** Why the gateway stopped a reply: it repeated itself, only thought, went quiet, or hit the hard max-duration ceiling. */
export type WatchdogReason = "loop" | "reasoning-limit" | "idle" | "max-duration";

// A loop is either an exact repeat (a unit of 64-1024 characters back to back at least 8 times
// over at least 4 KiB) or a drifting/numbered repetition loop (after normalizing counters/list
// markers, a prose unit of >= 4 words repeated back to back over at least 3 KiB), seen at two
// checks in a row. Checks run each time a channel grows by 1 KiB (2 KiB for tool streams).
const WINDOW_CHARS = 16 * 1024;
const CHECK_EVERY_CHARS = 1024;
const MIN_UNIT = 64;
const MAX_UNIT = 1024;
const MIN_REPEATS = 8;
const MIN_SPAN = 4 * 1024;
const PROBE_CHARS = 64;

const DRIFT_MIN_UNIT = 24;
const DRIFT_MIN_REPEATS = 12;
const DRIFT_MIN_SPAN = 3 * 1024;
const DRIFT_PROBE_CHARS = 32;
const DRIFT_MIN_WORDS = 4;
const DRIFT_MIN_NON_PLACEHOLDER_CHARS = 28;
const DRIFT_TRAILING_LINES = 24;
const DRIFT_DOMINANT_LINE_COUNT = 20;

// Tool argument streams can legitimately carry structured boilerplate (tables, fixtures), so they
// use a larger window and span ceiling than prose while still catching runaway JSON/arg loops.
const TOOL_WINDOW_CHARS = 48 * 1024;
const TOOL_CHECK_EVERY_CHARS = 2048;
const TOOL_MIN_REPEATS = 16;
const TOOL_MIN_SPAN = 16 * 1024;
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

function endsInExactLoop(
  text: string,
  minSpan: number,
  minRepeats: number,
  minUnit: number = MIN_UNIT,
  probeChars: number = PROBE_CHARS,
): { readonly matched: boolean; readonly unit?: string } {
  const length = text.length;
  if (length < minSpan || length <= probeChars) return { matched: false };
  const probe = text.slice(length - probeChars);
  const previous = text.lastIndexOf(probe, length - probeChars - 1);
  if (previous < 0) return { matched: false };
  const period = length - probeChars - previous;
  const unit = period < minUnit ? period * Math.ceil(minUnit / period) : period;
  if (unit > MAX_UNIT) return { matched: false };
  const span = Math.max(unit * minRepeats, minSpan);
  if (span > length) return { matched: false };
  for (let index = length - span + unit; index < length; index++) {
    if (text.charCodeAt(index) !== text.charCodeAt(index - unit)) return { matched: false };
  }
  return { matched: true, unit: text.slice(length - unit) };
}

const STRUCTURED_OUTPUT_LINE_PATTERN =
  /^\s*(?:\|.*\|$|insert\s+into\b|values\s*\(|\(\s*['"#\d][^)]*\)\s*[,;]?$|(?:expect|assert\w*|it|test)\s*\(|case\s+[\w"'#]+\s*:)/i;

function isStructuredOutputLine(line: string): boolean {
  return STRUCTURED_OUTPUT_LINE_PATTERN.test(line.trim());
}

function isStructuredOutputUnit(unit: string): boolean {
  const nonEmpty = unit
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every(isStructuredOutputLine);
}

function isSubstantiveProseUnit(unit: string): boolean {
  if (isStructuredOutputUnit(unit)) return false;
  const nonPlaceholder = unit.replace(/[#\s]/g, "");
  const cjkChars = unit.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu,
  );
  if (cjkChars !== null && cjkChars.length >= 12 && nonPlaceholder.length >= 14) {
    return true;
  }
  const words = unit.match(/\p{L}{2,}/gu);
  if (words === null || words.length < DRIFT_MIN_WORDS) return false;
  return nonPlaceholder.length >= DRIFT_MIN_NON_PLACEHOLDER_CHARS;
}

function normalizeDriftingText(text: string): string {
  return text
    .replace(/^\s*(?:\([a-zA-Z]\)|[a-zA-Z][.)])\s+/gm, "# ")
    .replace(/(?<![A-Za-z_])\d+(?:\.\d+)?(?![A-Za-z_])/g, "#");
}

function normalizeLineSkeleton(line: string): string {
  return line
    .replace(
      /^\s*(?:[-*•]+|(?:step|attempt|pass|try|item|option|part|phase|note|line|iteration|round|check|шаг|пункт|الخطوة)\s*#?\d*\s*[:.)-]?|第\s*\d+\s*[步项条]?\s*[:：.)-]?|\d+[.):-]|\([a-zA-Z0-9]+\)|[a-zA-Z][.)])\s*/iu,
      "",
    )
    .replace(/(?<![A-Za-z_])\d+(?:\.\d+)?(?![A-Za-z_])/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Detects drifting or numbered repetition loops where counters/bullets increment on every line
 * (e.g. "Step 1: Let me verify... / Step 2: Let me verify..."), including non-Latin scripts
 * (CJK, Cyrillic, Arabic), while avoiding false positives on Markdown tables, SQL INSERT batches,
 * and structured test assertion blocks (`expect(...)` / `assert...`).
 */
export function endsInDriftingLoop(
  text: string,
  minSpan: number = DRIFT_MIN_SPAN,
  minRepeats: number = DRIFT_MIN_REPEATS,
): boolean {
  if (text.length < minSpan) return false;

  const normalized = normalizeDriftingText(text);
  const periodic = endsInExactLoop(
    normalized,
    minSpan,
    minRepeats,
    DRIFT_MIN_UNIT,
    DRIFT_PROBE_CHARS,
  );
  if (periodic.matched && periodic.unit !== undefined && isSubstantiveProseUnit(periodic.unit)) {
    return true;
  }

  // Line-level near-duplicate skeleton check for slightly varying prefixes/numbering.
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < DRIFT_TRAILING_LINES) return false;
  // Take enough trailing lines (up to 80) to span at least minSpan characters.
  const tail: string[] = [];
  let tailChars = 0;
  for (let i = lines.length - 1; i >= 0 && tail.length < 80; i -= 1) {
    const line = lines[i]!;
    tail.push(line);
    tailChars += line.length + 1;
    if (tail.length >= DRIFT_TRAILING_LINES && tailChars >= minSpan) break;
  }
  if (tail.length < DRIFT_TRAILING_LINES || tailChars < minSpan) return false;

  // Exempt legitimate structured tabular/SQL/test-assertion output blocks from drifting-loop stops.
  const structuredCount = tail.filter(isStructuredOutputLine).length;
  if (structuredCount >= Math.ceil(tail.length * 0.8)) {
    return false;
  }

  const counts = new Map<string, number>();
  let topSkeleton = "";
  let topCount = 0;
  for (const line of tail) {
    const skeleton = normalizeLineSkeleton(line);
    if (skeleton.length === 0) continue;
    const nextCount = (counts.get(skeleton) ?? 0) + 1;
    counts.set(skeleton, nextCount);
    if (nextCount > topCount) {
      topCount = nextCount;
      topSkeleton = skeleton;
    }
  }
  const minDominant = Math.max(DRIFT_DOMINANT_LINE_COUNT, Math.ceil(tail.length * 0.8));
  return topCount >= minDominant && isSubstantiveProseUnit(topSkeleton);
}

/** Whether `text` ends in an exact or drifting/numbered repetition loop over the loop thresholds. */
export function endsInLoop(text: string): boolean {
  return endsInExactLoop(text, MIN_SPAN, MIN_REPEATS).matched || endsInDriftingLoop(text);
}

export interface InferenceWatchdog {
  /** Feeds one piece of generated text; returns why to stop, once there is a reason. */
  readonly onDelta: (channel: DeltaChannel, text: string) => WatchdogReason | undefined;
}

/**
 * Monitors `answer`, `reasoning`, and `tool` streams for exact or drifting repetition loops and
 * runaway reasoning. Tool streams use higher span thresholds so legitimate repetitive boilerplate
 * in generated files passes while infinite tool-argument loops are still terminated.
 */
export function makeInferenceWatchdog(options?: {
  readonly reasoningLimitChars?: number;
}): InferenceWatchdog {
  const reasoningLimit = options?.reasoningLimitChars ?? DEFAULT_REASONING_LIMIT_CHARS;
  const windows: Record<DeltaChannel, string> = { answer: "", reasoning: "", tool: "" };
  const grown: Record<DeltaChannel, number> = { answer: 0, reasoning: 0, tool: 0 };
  const suspected: Record<DeltaChannel, boolean> = { answer: false, reasoning: false, tool: false };
  let reasoningChars = 0;
  let answered = false;

  const check = (channel: DeltaChannel, text: string): boolean => {
    const maxWindow = channel === "tool" ? TOOL_WINDOW_CHARS : WINDOW_CHARS;
    const checkEvery = channel === "tool" ? TOOL_CHECK_EVERY_CHARS : CHECK_EVERY_CHARS;
    const next = windows[channel] + text;
    windows[channel] = next.length > maxWindow ? next.slice(next.length - maxWindow) : next;
    grown[channel] += text.length;
    if (grown[channel] < checkEvery) return false;
    grown[channel] = 0;
    const looping =
      channel === "tool"
        ? endsInExactLoop(windows.tool, TOOL_MIN_SPAN, TOOL_MIN_REPEATS).matched ||
          endsInDriftingLoop(windows.tool, TOOL_MIN_SPAN, TOOL_MIN_REPEATS)
        : endsInLoop(windows[channel]);
    const confirmed = looping && suspected[channel];
    suspected[channel] = looping;
    return confirmed;
  };

  return {
    onDelta: (channel, text) => {
      if (channel === "tool") {
        answered = true;
        return check("tool", text) ? "loop" : undefined;
      }
      if (channel === "answer") answered = true;
      else reasoningChars += text.length;
      if (check(channel, text)) return "loop";
      return !answered && reasoningChars > reasoningLimit ? "reasoning-limit" : undefined;
    },
  };
}
