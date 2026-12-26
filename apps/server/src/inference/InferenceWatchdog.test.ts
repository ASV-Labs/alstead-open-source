import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_RUN_IDLE_TIMEOUT_MS,
  DEFAULT_RUN_MAX_DURATION_MS,
  createStalledRunWatchdog,
  endsInDriftingLoop,
  endsInLoop,
  makeInferenceWatchdog,
  type StalledRunEvent,
} from "./InferenceWatchdog.ts";

const feed = (
  watchdog: ReturnType<typeof makeInferenceWatchdog>,
  channel: "answer" | "reasoning" | "tool",
  text: string,
  chunk = 256,
) => {
  for (let index = 0; index < text.length; index += chunk) {
    const reason = watchdog.onDelta(channel, text.slice(index, index + chunk));
    if (reason !== undefined) return { reason, at: index + chunk };
  }
  return undefined;
};

describe("endsInLoop", () => {
  it("sees a short unit repeated over 4 KiB, and not text that only resembles itself", () => {
    expect(endsInLoop("Here is the list: " + "[],".repeat(2000))).toBe(true);
    const lines = Array.from({ length: 400 }, (_, index) => `  case ${index}: return ${index};\n`);
    expect(endsInLoop(lines.join(""))).toBe(false);
    expect(endsInLoop("ok ".repeat(100))).toBe(false);
  });
  it("catches drifting and numbered text repetition loops while allowing terse switch-case code", () => {
    const numberedLoop = Array.from(
      { length: 90 },
      (_, idx) => `Step ${idx + 1}: Let me double-check the database migration file carefully.\n`,
    ).join("");
    expect(endsInDriftingLoop(numberedLoop)).toBe(true);
    expect(endsInLoop(numberedLoop)).toBe(true);

    const driftingSkeletonLoop = Array.from(
      { length: 60 },
      (_, idx) =>
        `${idx % 2 === 0 ? `Attempt ${idx + 1}:` : `-`} I should inspect the configuration settings once more before continuing with item ${idx}.\n`,
    ).join("");
    expect(endsInDriftingLoop(driftingSkeletonLoop)).toBe(true);

    // Terse code switch tables must NOT false-positive
    const switchLines = Array.from(
      { length: 400 },
      (_, index) => `  case ${index}: return ${index};\n`,
    ).join("");
    expect(endsInDriftingLoop(switchLines)).toBe(false);
    expect(endsInLoop(switchLines)).toBe(false);
  });
});

describe("makeInferenceWatchdog", () => {
  it("stops a looping answer only after two checks see the loop", () => {
    const stopped = feed(makeInferenceWatchdog(), "answer", "Start. " + "[],".repeat(4000));
    expect(stopped?.reason).toBe("loop");
    expect(stopped?.at).toBeGreaterThan(4096);
  });

  it("stops a drifting numbered loop in the answer stream", () => {
    const drifting = Array.from(
      { length: 140 },
      (_, idx) => `${idx + 1}. Please verify the server configuration file again carefully.\n`,
    ).join("");
    const stopped = feed(makeInferenceWatchdog(), "answer", drifting);
    expect(stopped?.reason).toBe("loop");
  });

  it("allows moderate repeated tool boilerplate, catches runaway tool-argument loops, and stops reasoning that never answers", () => {
    // Moderate repetitive boilerplate (< 16 KiB) passes safely
    expect(feed(makeInferenceWatchdog(), "tool", "x = 1\n".repeat(1500))).toBeUndefined();
    // Runaway infinite tool-argument loop (> 16 KiB + 2 checks) IS caught
    const runawayTool = feed(
      makeInferenceWatchdog(),
      "tool",
      '{"path":"a.ts","line":"repeat"},'.repeat(1200),
    );
    expect(runawayTool?.reason).toBe("loop");

    const thinking = makeInferenceWatchdog({ reasoningLimitChars: 2048 });
    expect(
      feed(
        thinking,
        "reasoning",
        "Let me think about the next step carefully. ".repeat(3).padEnd(1500, "."),
      ),
    ).toBeUndefined();
    expect(
      feed(thinking, "reasoning", "Different thoughts, still none answered. ".repeat(20))?.reason,
    ).toBe("reasoning-limit");
  });

  it("lets an answer end the reasoning-only limit", () => {
    const answered = makeInferenceWatchdog({ reasoningLimitChars: 2048 });
    answered.onDelta("answer", "Done.");
    expect(
      feed(
        answered,
        "reasoning",
        Array.from({ length: 300 }, (_, index) => `Thought ${index} after answering. `).join(""),
      ),
    ).toBeUndefined();
  });

  it("does not false-positive on Markdown tables, SQL INSERT batches, or expect() test blocks while catching non-Latin drifting loops", () => {
    // 1. Legitimate Markdown table with 80 numbered rows -> MUST NOT trip drifting loop
    const mdTable = Array.from(
      { length: 80 },
      (_, i) => `| Row ${i + 1} | Feature status verified cleanly in build ${i + 100} | PASS |`,
    ).join("\n");
    expect(endsInDriftingLoop(mdTable)).toBe(false);

    // 2. Legitimate SQL INSERT batch with 80 numbered rows -> MUST NOT trip drifting loop
    const sqlInserts = Array.from(
      { length: 80 },
      (_, i) =>
        `INSERT INTO audit_events (id, category, summary) VALUES (${i + 1}, 'sync', 'Completed batch record number ${i + 1}');`,
    ).join("\n");
    expect(endsInDriftingLoop(sqlInserts)).toBe(false);

    // 3. Legitimate test assertion block with 80 numbered assertions -> MUST NOT trip drifting loop
    const testAssertions = Array.from(
      { length: 80 },
      (_, i) =>
        `expect(parseRecord(fixtures[${i}])).toEqual({ id: ${i}, status: "verified", ok: true });`,
    ).join("\n");
    expect(endsInDriftingLoop(testAssertions)).toBe(false);

    // 4. CJK drifting numbered prose loop -> MUST be caught
    const cjkLoop = Array.from(
      { length: 120 },
      (_, i) => `第${i + 1}步：让我再次仔细检查这个问题以确保所有配置完全正确无误。`,
    ).join("\n");
    expect(endsInDriftingLoop(cjkLoop)).toBe(true);

    // 5. Cyrillic drifting numbered prose loop -> MUST be caught
    const cyrillicLoop = Array.from(
      { length: 80 },
      (_, i) =>
        `Шаг ${i + 1}: Давайте ещё раз внимательно проверим конфигурацию сервера перед запуском.`,
    ).join("\n");
    expect(endsInDriftingLoop(cyrillicLoop)).toBe(true);

    // 6. Arabic drifting numbered prose loop -> MUST be caught
    const arabicLoop = Array.from(
      { length: 80 },
      (_, i) =>
        `الخطوة ${i + 1}: دعنا نتحقق مرة أخرى من إعدادات الخادم بعناية قبل التنفيذ النهائي.`,
    ).join("\n");
    expect(endsInDriftingLoop(arabicLoop)).toBe(true);
  });
});

describe("createStalledRunWatchdog", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out a silent zombie run after the default 15-minute idle threshold", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-11T12:00:00.000Z"));
    const events: StalledRunEvent[] = [];

    const watchdog = createStalledRunWatchdog({
      runId: "run:grok-zombie-1",
      onTimeout: (event) => events.push(event),
    });

    vi.advanceTimersByTime(DEFAULT_RUN_IDLE_TIMEOUT_MS - 1);
    expect(events).toHaveLength(0);
    expect(watchdog.isStopped()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      runId: "run:grok-zombie-1",
      reason: "idle-timeout",
      idleMs: DEFAULT_RUN_IDLE_TIMEOUT_MS,
      elapsedMs: DEFAULT_RUN_IDLE_TIMEOUT_MS,
      message: "Run timed out after 15m with no stream/heartbeat activity",
    });
    expect(watchdog.isStopped()).toBe(true);
    expect(watchdog.getTimeoutEvent()).toEqual(events[0]);

    // Subsequent heartbeats and advancing past the hard ceiling must not re-fire.
    watchdog.heartbeat();
    vi.advanceTimersByTime(DEFAULT_RUN_MAX_DURATION_MS * 2);
    expect(events).toHaveLength(1);
  });

  it("keeps an active run alive while stream heartbeats arrive within the idle window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-11T12:00:00.000Z"));
    const onTimeout = vi.fn();

    const watchdog = createStalledRunWatchdog({
      idleTimeoutMs: 15 * 60 * 1_000,
      maxDurationMs: 2 * 60 * 60 * 1_000,
      onTimeout,
    });

    // Heartbeat every 10 minutes for 50 minutes: well past 15m idle, still under 2h ceiling.
    for (let step = 0; step < 5; step += 1) {
      vi.advanceTimersByTime(10 * 60 * 1_000);
      watchdog.heartbeat();
    }
    expect(onTimeout).not.toHaveBeenCalled();
    expect(watchdog.isStopped()).toBe(false);
    expect(watchdog.getSnapshot()).toMatchObject({
      elapsedMs: 50 * 60 * 1_000,
      idleMs: 0,
      timedOut: false,
      stopped: false,
    });

    // Once heartbeats stop, idle timeout fires 15 minutes later.
    vi.advanceTimersByTime(15 * 60 * 1_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onTimeout).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "idle-timeout",
        idleMs: 15 * 60 * 1_000,
        elapsedMs: 65 * 60 * 1_000,
        message: "Run timed out after 15m with no stream/heartbeat activity",
      }),
    );
  });

  it("enforces the hard 2-hour max-run ceiling even when heartbeats continue arriving", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-11T12:00:00.000Z"));
    const events: StalledRunEvent[] = [];

    const watchdog = createStalledRunWatchdog({
      runId: "run:keepalive-zombie",
      onTimeout: (event) => events.push(event),
    });

    // Send a keepalive heartbeat every 10 minutes for 3 hours.
    for (let step = 0; step < 18; step += 1) {
      vi.advanceTimersByTime(10 * 60 * 1_000);
      watchdog.touch();
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      runId: "run:keepalive-zombie",
      reason: "max-duration",
      idleMs: 10 * 60 * 1_000,
      elapsedMs: DEFAULT_RUN_MAX_DURATION_MS,
      message: "Run timed out after reaching maximum duration of 2h",
    });
    expect(watchdog.isStopped()).toBe(true);
  });

  it("disarms both timers cleanly when stopped before timeout", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();

    const watchdog = createStalledRunWatchdog({
      idleTimeoutMs: 5_000,
      maxDurationMs: 20_000,
      onTimeout,
    });

    vi.advanceTimersByTime(2_000);
    watchdog.stop();
    watchdog.stop(); // idempotent
    watchdog.heartbeat(); // no-op after stop

    vi.advanceTimersByTime(60_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(watchdog.isStopped()).toBe(true);
    expect(watchdog.getTimeoutEvent()).toBeUndefined();
  });

  it("supports custom virtual clocks, disabling maxDurationMs, and rejects invalid durations", () => {
    let virtualNow = 1_000;
    let nextId = 1;
    const scheduled = new Map<number, { at: number; callback: () => void }>();
    const advanceTo = (target: number) => {
      virtualNow = target;
      for (const [id, entry] of Array.from(scheduled.entries())) {
        if (entry.at <= virtualNow) {
          scheduled.delete(id);
          entry.callback();
        }
      }
    };

    const events: StalledRunEvent[] = [];
    const watchdog = createStalledRunWatchdog({
      idleTimeoutMs: 30_000,
      maxDurationMs: null,
      onTimeout: (event) => events.push(event),
      clock: {
        now: () => virtualNow,
        setTimeout: (callback, ms) => {
          const id = nextId++;
          scheduled.set(id, { at: virtualNow + ms, callback });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          scheduled.delete(handle as unknown as number);
        },
      },
    });

    advanceTo(21_000);
    watchdog.heartbeat();
    advanceTo(50_999);
    expect(events).toHaveLength(0);
    advanceTo(51_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.message).toBe("Run timed out after 30s with no stream/heartbeat activity");

    expect(() => createStalledRunWatchdog({ idleTimeoutMs: 0, onTimeout: () => {} })).toThrow(
      RangeError,
    );
    expect(() =>
      createStalledRunWatchdog({ idleTimeoutMs: 1_000, maxDurationMs: -1, onTimeout: () => {} }),
    ).toThrow(RangeError);
  });
});
