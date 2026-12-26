import type {
  InferenceServerId,
  InferenceStopReason,
  InferenceThreadStop,
  RunId,
  ThreadId,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as InferenceRequests from "../persistence/InferenceRequests.ts";

// Long enough for a harness's automatic retry, short of a user's next turn.
const RETRY_REFUSAL_MS = 60_000;
const MAX_REMEMBERED = 200;

/** Gateway stops retained for thread notices and duplicate-retry refusal. */
export class InferenceStops extends Context.Service<
  InferenceStops,
  {
    readonly record: (stop: {
      readonly threadId: ThreadId | undefined;
      readonly runId: RunId | null;
      /** Digest of the stopped request's body, so only the same request is refused again. */
      readonly digest: string | undefined;
      readonly serverId: InferenceServerId;
      readonly model: string;
      readonly reason: InferenceStopReason;
      readonly atMs: number;
    }) => Effect.Effect<void>;
    /**
     * The thread's stop while its notice should show. Memory answers first; after a restart, or
     * once memory has evicted it, the request log does: a stop only while the thread's latest
     * completed-or-stopped request is the stopped one, so a later completion clears it.
     */
    readonly latest: (threadId: ThreadId) => Effect.Effect<InferenceThreadStop | null>;
    /**
     * Whether this thread sent this exact request moments after its reply was stopped, so the
     * retry would only run away again. The digest is computed only when the thread has a recent
     * stop.
     */
    readonly refusesRetry: (request: {
      readonly threadId: ThreadId | undefined;
      readonly digest: Effect.Effect<string | undefined>;
      readonly nowMs: number;
    }) => Effect.Effect<boolean>;
    /** A later request of the stopped run completed: the run recovered, so its notice goes. */
    readonly recovered: (request: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly receivedAtMs: number;
    }) => Effect.Effect<void>;
  }
>()("@alstead/server/inference/InferenceStops") {}

interface ThreadStop {
  readonly stop: InferenceThreadStop;
  readonly runId: RunId | null;
  readonly atMs: number;
}

export const make = Effect.gen(function* () {
  const requestLog = yield* InferenceRequests.InferenceRequestLog;
  const byThread = yield* Ref.make(new Map<ThreadId, ThreadStop>());
  // Requests without a thread share one scope; a body digest still tells their requests apart.
  const lastStopAt = yield* Ref.make(new Map<ThreadId | "", number>());
  const stoppedRequests = yield* Ref.make(new Map<string, number>());
  const bounded = <K, V>(map: Map<K, V>) => {
    while (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value as K);
    return map;
  };
  /** Re-inserts so the most recent entry is the last one evicted. */
  const remember = <K, V>(all: Map<K, V>, key: K, value: V) => {
    const next = new Map(all);
    next.delete(key);
    return bounded(next.set(key, value));
  };
  const requestKey = (scope: ThreadId | "", digest: string) => `${scope}\n${digest}`;

  return InferenceStops.of({
    record: Effect.fn("InferenceStops.record")(function* (stop) {
      const { threadId, runId, digest, atMs } = stop;
      if (threadId !== undefined) {
        const notice = {
          serverId: stop.serverId,
          model: stop.model,
          reason: stop.reason,
          at: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
        };
        yield* Ref.update(byThread, (all) =>
          remember(all, threadId, { stop: notice, runId, atMs }),
        );
      }
      if (digest !== undefined) {
        const scope = threadId ?? "";
        yield* Ref.update(lastStopAt, (all) => remember(all, scope, atMs));
        yield* Ref.update(stoppedRequests, (all) => remember(all, requestKey(scope, digest), atMs));
      }
    }),
    latest: Effect.fn("InferenceStops.latest")(function* (threadId) {
      const remembered = (yield* Ref.get(byThread)).get(threadId);
      if (remembered !== undefined) return remembered.stop;
      const last = yield* requestLog.latestForThread(threadId);
      return last?.stopReason === undefined
        ? null
        : {
            serverId: last.serverId,
            model: last.model,
            reason: last.stopReason,
            at: last.completedAt,
          };
    }),
    refusesRetry: Effect.fn("InferenceStops.refusesRetry")(function* (request) {
      const scope = request.threadId ?? "";
      const recent = (yield* Ref.get(lastStopAt)).get(scope);
      if (recent === undefined || request.nowMs - recent >= RETRY_REFUSAL_MS) return false;
      const digest = yield* request.digest;
      if (digest === undefined) return false;
      const at = (yield* Ref.get(stoppedRequests)).get(requestKey(scope, digest));
      return at !== undefined && request.nowMs - at < RETRY_REFUSAL_MS;
    }),
    recovered: Effect.fn("InferenceStops.recovered")(function* (request) {
      const current = (yield* Ref.get(byThread)).get(request.threadId);
      if (
        current === undefined ||
        current.runId !== request.runId ||
        request.receivedAtMs < current.atMs
      ) {
        return;
      }
      yield* Ref.update(byThread, (all) => {
        const next = new Map(all);
        if (next.get(request.threadId) === current) next.delete(request.threadId);
        return next;
      });
    }),
  });
});

export const layer = Layer.effect(InferenceStops, make);
