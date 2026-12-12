import { describe, expect, it } from "@effect/vitest";
import { InferenceServerId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as InferenceStops from "./InferenceStops.ts";

const thread = ThreadId.make("thread-1");
const stop = {
  threadId: thread,
  runId: RunId.make("run-1"),
  digest: "same-body",
  serverId: InferenceServerId.make("rtx"),
  model: "GLM-5.3-Flash",
  reason: "loop" as const,
  atMs: 1_000,
};

// A real request log, so the restart fallback reads the same rows the gateway writes.
const logLayer = InferenceRequests.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

const logRow = (
  requestId: string,
  overrides: Partial<InferenceRequests.InferenceRequestRecord>,
): InferenceRequests.InferenceRequestRecord => ({
  requestId,
  serverId: stop.serverId,
  model: stop.model,
  threadId: thread,
  runId: stop.runId,
  parentRunId: null,
  purpose: "interactive",
  status: "completed",
  fallbackFrom: null,
  staticPrefixHash: null,
  receivedAt: 0,
  queueWaitMs: null,
  ttftMs: null,
  decodeMs: null,
  durationMs: null,
  promptTokens: null,
  cachedPromptTokens: null,
  completionTokens: null,
  stopReason: null,
  ...overrides,
});

describe("InferenceStops", () => {
  it.effect("refuses the same request from the same thread for one minute", () =>
    Effect.gen(function* () {
      const stops = yield* InferenceStops.make;
      yield* stops.record(stop);
      const refuses = (threadId: ThreadId | undefined, digest: string, nowMs: number) =>
        stops.refusesRetry({ threadId, digest: Effect.succeed(digest), nowMs });
      expect(yield* refuses(thread, "same-body", 30_000)).toBe(true);
      expect(yield* refuses(thread, "same-body", 61_000)).toBe(false);
      // The user's next message, or anything else the thread asks, is a different request.
      expect(yield* refuses(thread, "next-message", 2_000)).toBe(false);
      expect(yield* refuses(ThreadId.make("thread-2"), "same-body", 2_000)).toBe(false);
      expect(yield* refuses(undefined, "same-body", 2_000)).toBe(false);
      expect(yield* stops.latest(thread)).toMatchObject({
        reason: "loop",
        model: "GLM-5.3-Flash",
      });
    }).pipe(Effect.provide(logLayer)),
  );

  it.effect("drops a thread's notice only when a later request of the stopped run completes", () =>
    Effect.gen(function* () {
      const stops = yield* InferenceStops.make;
      yield* stops.record(stop);
      // Sent before the stop, or by another run: the stopped run has not recovered.
      yield* stops.recovered({ threadId: thread, runId: stop.runId, receivedAtMs: 500 });
      yield* stops.recovered({ threadId: thread, runId: RunId.make("run-2"), receivedAtMs: 2_000 });
      expect(yield* stops.latest(thread)).not.toBeNull();
      yield* stops.recovered({ threadId: thread, runId: stop.runId, receivedAtMs: 2_000 });
      expect(yield* stops.latest(thread)).toBeNull();
    }).pipe(Effect.provide(logLayer)),
  );

  it.effect("hashes a request only when its thread had a recent stop", () =>
    Effect.gen(function* () {
      const stops = yield* InferenceStops.make;
      let hashed = 0;
      const digest = Effect.sync(() => {
        hashed += 1;
        return "same-body";
      });
      expect(yield* stops.refusesRetry({ threadId: thread, digest, nowMs: 2_000 })).toBe(false);
      yield* stops.record(stop);
      expect(yield* stops.refusesRetry({ threadId: thread, digest, nowMs: 90_000 })).toBe(false);
      expect(hashed).toBe(0);
      expect(yield* stops.refusesRetry({ threadId: thread, digest, nowMs: 2_000 })).toBe(true);
      expect(hashed).toBe(1);
    }).pipe(Effect.provide(logLayer)),
  );

  it.effect("a thread's stop survives a restart through the request log", () =>
    Effect.gen(function* () {
      const log = yield* InferenceRequests.InferenceRequestLog;
      yield* log.record(logRow("before", { receivedAt: 100, durationMs: 50 }));
      yield* log.record(
        logRow("stopped", {
          receivedAt: 400,
          durationMs: 600,
          status: "failed",
          stopReason: "loop",
        }),
      );
      // A failure the watchdog did not cause is not a recovery.
      yield* log.record(logRow("failed", { receivedAt: 1_500, status: "failed" }));
      // A fresh InferenceStops is what the server has after a restart: nothing in memory.
      const restarted = yield* InferenceStops.make;
      expect(yield* restarted.latest(thread)).toEqual({
        serverId: stop.serverId,
        model: stop.model,
        reason: "loop",
        at: "1970-01-01T00:00:01.000Z",
      });
      expect(yield* restarted.latest(ThreadId.make("thread-2"))).toBeNull();
    }).pipe(Effect.provide(logLayer)),
  );

  it.effect("the logged stop clears once a later request of the thread completes", () =>
    Effect.gen(function* () {
      const log = yield* InferenceRequests.InferenceRequestLog;
      yield* log.record(
        logRow("stopped", {
          receivedAt: 400,
          durationMs: 600,
          status: "failed",
          stopReason: "idle",
        }),
      );
      yield* log.record(logRow("recovered", { receivedAt: 2_000, durationMs: 100 }));
      const restarted = yield* InferenceStops.make;
      expect(yield* restarted.latest(thread)).toBeNull();
    }).pipe(Effect.provide(logLayer)),
  );

  it.effect("memory answers before the request log", () =>
    Effect.gen(function* () {
      const log = yield* InferenceRequests.InferenceRequestLog;
      yield* log.record(
        logRow("stopped", {
          receivedAt: 400,
          durationMs: 600,
          status: "failed",
          stopReason: "idle",
        }),
      );
      const stops = yield* InferenceStops.make;
      yield* stops.record({ ...stop, atMs: 5_000 });
      expect(yield* stops.latest(thread)).toEqual({
        serverId: stop.serverId,
        model: stop.model,
        reason: "loop",
        at: "1970-01-01T00:00:05.000Z",
      });
    }).pipe(Effect.provide(logLayer)),
  );
});
