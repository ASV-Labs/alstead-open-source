import type {
  InferenceGatewayQueue,
  InferenceRequestPurpose,
  InferenceServerId,
  InferenceServerModel,
  ThreadId,
  UnifiedMemoryTelemetry,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as Settings from "../serverSettings.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

/** Scheduled and background requests waiting this long rank with interactive ones, so none starve. */
export const AGING_MS = 30_000;
/** Per server; past this the gateway refuses instead of queueing. */
export const MAX_WAITING = 64;
/** Local generations can run for minutes, so the wait bound is generous. */
export const MAX_WAIT_MS = 10 * 60_000;

export class InferenceAdmissionError extends Schema.TaggedError<InferenceAdmissionError>()(
  "InferenceAdmissionError",
  {
    reason: Schema.Literals(["queue_full", "timed_out"]),
    message: Schema.String,
  },
) {}

export interface AdmissionTicket {
  readonly serverId: InferenceServerId;
  readonly purpose: InferenceRequestPurpose;
  readonly threadId?: ThreadId | undefined;
}

export interface AdmissionQueueStats {
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly interactiveCount: number;
}

export type MemoryFitAction = "allow" | "warn" | "downgrade";

export interface MemoryFitCheckInput {
  readonly model: Pick<
    InferenceServerModel,
    "id" | "sizeBytes" | "servedContextWindow" | "kvCacheBytesPerToken" | "kvCacheWindowBytes"
  >;
  readonly memory: Pick<
    UnifiedMemoryTelemetry,
    "availableGb" | "totalGb" | "pressure" | "vramTotalGb" | "vramUsedGb" | "unifiedMemory"
  >;
  /** Effective context tokens for KV cache headroom estimation (defaults to servedContextWindow or 8192). */
  readonly contextTokens?: number;
  /** Resident models already occupy memory, so only KV headroom and critical pressure apply. */
  readonly alreadyResident?: boolean;
}

export interface MemoryFitVerdict {
  readonly action: MemoryFitAction;
  readonly fit: boolean;
  readonly estimatedRequiredGb: number;
  readonly availableHeadroomGb: number;
  readonly kvCacheGb: number;
  readonly reason: string | null;
}

const GIB = 1024 ** 3;
const DEFAULT_KV_CONTEXT_TOKENS = 8_192;
const UNIFIED_RAM_RESERVE_GB = 2.0;
const DISCRETE_VRAM_RESERVE_GB = 1.0;

function estimateWeightsGb(model: MemoryFitCheckInput["model"]): number {
  if (model.sizeBytes !== undefined && Number.isFinite(model.sizeBytes) && model.sizeBytes > 0) {
    return model.sizeBytes / GIB;
  }
  const match = /(?:^|[:\-_/@])(\d+(?:\.\d+)?)\s*b(?:$|[:\-_/@a-z])/i.exec(model.id);
  if (match !== null) {
    const billions = Number(match[1]);
    if (Number.isFinite(billions) && billions > 0) {
      return billions * 0.65;
    }
  }
  return 0;
}

function estimateKvCacheGb(
  model: MemoryFitCheckInput["model"],
  weightsGb: number,
  contextTokens: number,
): number {
  if (
    model.kvCacheBytesPerToken !== undefined &&
    Number.isFinite(model.kvCacheBytesPerToken) &&
    model.kvCacheBytesPerToken >= 0
  ) {
    const bytes =
      model.kvCacheBytesPerToken * contextTokens + Math.max(0, model.kvCacheWindowBytes ?? 0);
    return bytes / GIB;
  }
  // Conservative fallback when GGUF KV attention metadata is absent.
  const baseWeights = weightsGb > 0 ? weightsGb : 4;
  return Math.max(0.25, baseWeights * 0.03 * (contextTokens / DEFAULT_KV_CONTEXT_TOKENS));
}

/**
 * Estimates model weights + KV cache memory footprint in GiB for a given context size.
 */
export function estimateModelMemoryFootprintGb(input: {
  readonly model: MemoryFitCheckInput["model"];
  readonly contextTokens?: number;
  readonly alreadyResident?: boolean;
}): {
  readonly weightsGb: number;
  readonly kvCacheGb: number;
  readonly totalGb: number;
} {
  const round2 = (value: number) => Math.max(0, Number(value.toFixed(2)));
  const fullWeightsGb = estimateWeightsGb(input.model);
  const weightsGb = input.alreadyResident === true ? 0 : round2(fullWeightsGb);
  const hasExactKvMetadata =
    input.model.kvCacheBytesPerToken !== undefined &&
    Number.isFinite(input.model.kvCacheBytesPerToken) &&
    input.model.kvCacheBytesPerToken >= 0;
  const defaultCtxTokens = hasExactKvMetadata
    ? (input.model.servedContextWindow ?? DEFAULT_KV_CONTEXT_TOKENS)
    : Math.min(input.model.servedContextWindow ?? DEFAULT_KV_CONTEXT_TOKENS, 32_768);
  const ctxTokens = Math.max(1_024, Math.floor(input.contextTokens ?? defaultCtxTokens));
  const kvCacheGb = round2(estimateKvCacheGb(input.model, fullWeightsGb, ctxTokens));
  return {
    weightsGb,
    kvCacheGb,
    totalGb: round2(weightsGb + kvCacheGb),
  };
}

/**
 * Pre-flight VRAM / Unified-Memory pressure and KV headroom guardrail.
 * Checks available VRAM (discrete NVIDIA) or Unified/System RAM minus an OS reserve against
 * model weights + KV cache footprint, returning `"allow"`, `"warn"`, or `"downgrade"`.
 */
export function evaluateMemoryFitGuardrail(input: MemoryFitCheckInput): MemoryFitVerdict {
  const round2 = (value: number) => Math.max(0, Number(value.toFixed(2)));
  const hasDiscreteVram =
    input.memory.vramTotalGb !== undefined &&
    input.memory.vramUsedGb !== undefined &&
    Number.isFinite(input.memory.vramTotalGb) &&
    input.memory.vramTotalGb > 0;
  const rawAvailableGb = hasDiscreteVram
    ? Math.max(0, input.memory.vramTotalGb! - input.memory.vramUsedGb!)
    : Math.max(0, input.memory.availableGb);
  const reserveGb = hasDiscreteVram ? DISCRETE_VRAM_RESERVE_GB : UNIFIED_RAM_RESERVE_GB;
  const availableHeadroomGb = round2(Math.max(0, rawAvailableGb - reserveGb));

  const footprint = estimateModelMemoryFootprintGb({
    model: input.model,
    ...(input.contextTokens !== undefined ? { contextTokens: input.contextTokens } : {}),
    ...(input.alreadyResident !== undefined ? { alreadyResident: input.alreadyResident } : {}),
  });
  const kvCacheGb = footprint.kvCacheGb;
  const estimatedRequiredGb = footprint.totalGb;

  if (input.alreadyResident !== true && estimatedRequiredGb > availableHeadroomGb) {
    return {
      action: "downgrade",
      fit: false,
      estimatedRequiredGb,
      availableHeadroomGb,
      kvCacheGb,
      reason: `Estimated model + KV cache (${estimatedRequiredGb} GB) exceeds available memory headroom (${availableHeadroomGb} GB).`,
    };
  }
  if (
    input.memory.pressure === "critical" &&
    input.alreadyResident !== true &&
    estimatedRequiredGb > availableHeadroomGb * 0.7
  ) {
    return {
      action: "downgrade",
      fit: false,
      estimatedRequiredGb,
      availableHeadroomGb,
      kvCacheGb,
      reason: `Critical host memory pressure (${input.memory.availableGb.toFixed(1)} GB free); downgrading oversized model (${estimatedRequiredGb} GB required).`,
    };
  }
  if (
    input.memory.pressure === "critical" ||
    estimatedRequiredGb > availableHeadroomGb * 0.85 ||
    (input.memory.pressure === "warn" &&
      input.alreadyResident !== true &&
      estimatedRequiredGb > availableHeadroomGb * 0.7)
  ) {
    return {
      action: "warn",
      fit: true,
      estimatedRequiredGb,
      availableHeadroomGb,
      kvCacheGb,
      reason: `Tight memory headroom (${estimatedRequiredGb} GB needed vs ${availableHeadroomGb} GB headroom; pressure=${input.memory.pressure}).`,
    };
  }

  return {
    action: "allow",
    fit: true,
    estimatedRequiredGb,
    availableHeadroomGb,
    kvCacheGb,
    reason: null,
  };
}

export class InferenceAdmission extends Context.Service<
  InferenceAdmission,
  {
    /** Waits for a generation slot on the ticket's server; the slot is held until the scope closes. */
    readonly admit: (
      ticket: AdmissionTicket,
    ) => Effect.Effect<void, InferenceAdmissionError, Scope.Scope>;
    /** Returns live active/waiting/interactive request counts (for safe background auto-unload). */
    readonly getQueueStats?: (serverId?: InferenceServerId) => Effect.Effect<AdmissionQueueStats>;
    /** Returns per-server queue stats across all servers that have seen activity. */
    readonly getAllQueueStats?: () => Effect.Effect<
      ReadonlyMap<InferenceServerId, AdmissionQueueStats>
    >;
  }
>()("@alstead/server/inference/InferenceAdmission") {}

interface Entry {
  readonly seq: number;
  readonly ticket: AdmissionTicket;
  readonly enqueuedAt: number;
  readonly granted: Deferred.Deferred<void>;
}

interface ServerQueue {
  readonly active: ReadonlyArray<Entry>;
  readonly waiting: ReadonlyArray<Entry>;
}

const RANK: Record<InferenceRequestPurpose, number> = {
  interactive: 0,
  scheduled: 1,
  persistent: 2,
  background: 3,
};

const orderWaiting = (waiting: ReadonlyArray<Entry>, now: number): ReadonlyArray<Entry> => {
  const rank = (entry: Entry) =>
    now - entry.enqueuedAt >= AGING_MS ? RANK.interactive : RANK[entry.ticket.purpose];
  return waiting.toSorted((a, b) => rank(a) - rank(b) || a.seq - b.seq);
};

/** Moves waiters into free slots, best first; returns the new queue and whom to wake. */
const dispatch = (queue: ServerQueue, capacity: number, now: number) => {
  const ordered = orderWaiting(queue.waiting, now);
  const free = Math.max(0, capacity - queue.active.length);
  const granted = ordered.slice(0, free);
  return {
    queue: { active: [...queue.active, ...granted], waiting: ordered.slice(free) },
    granted,
  };
};

/** The wire queue plus what is running, which only the gateway's own callers see. */
export type AdmissionQueue = InferenceGatewayQueue & {
  readonly active: ReadonlyArray<{
    readonly threadId?: ThreadId;
    readonly purpose: InferenceRequestPurpose;
  }>;
};

const toSnapshot = (capacity: number, queue: ServerQueue, now: number): AdmissionQueue => ({
  capacity,
  active: queue.active.map(({ ticket }) => ({
    ...(ticket.threadId === undefined ? {} : { threadId: ticket.threadId }),
    purpose: ticket.purpose,
  })),
  waiting: orderWaiting(queue.waiting, now).map(({ ticket }, index) => ({
    ...(ticket.threadId === undefined ? {} : { threadId: ticket.threadId }),
    purpose: ticket.purpose,
    position: index + 1,
  })),
});

export interface InferenceAdmissionOptions {
  readonly capacity: (serverId: InferenceServerId) => Effect.Effect<number>;
  readonly publish: (serverId: InferenceServerId, queue: AdmissionQueue) => Effect.Effect<void>;
}

const makeWithOptions = Effect.fn("InferenceAdmission.make")(function* (
  options: InferenceAdmissionOptions,
) {
  const queues = yield* Ref.make(new Map<InferenceServerId, ServerQueue>());
  const nextSeq = yield* Ref.make(0);
  // Updates race; publishes don't. Each publish sends the queue as it stands when its turn comes,
  // so the last one out is never older than the last change.
  const publishing = yield* Semaphore.make(1);

  /** Applies `change`, fills free slots, wakes whoever got one, and publishes the result. */
  const update = Effect.fn("InferenceAdmission.update")(function* (
    serverId: InferenceServerId,
    change: (queue: ServerQueue) => ServerQueue,
  ) {
    const capacity = yield* options.capacity(serverId);
    const now = yield* Clock.currentTimeMillis;
    const granted = yield* Ref.modify(queues, (all) => {
      const result = dispatch(
        change(all.get(serverId) ?? { active: [], waiting: [] }),
        capacity,
        now,
      );
      return [result.granted, new Map(all).set(serverId, result.queue)] as const;
    });
    yield* Effect.forEach(granted, (entry) => Deferred.succeed(entry.granted, undefined), {
      discard: true,
    });
    yield* publishing.withPermits(1)(
      Ref.get(queues).pipe(
        Effect.flatMap((all) =>
          options.publish(
            serverId,
            toSnapshot(capacity, all.get(serverId) ?? { active: [], waiting: [] }, now),
          ),
        ),
      ),
    );
  });

  const remove = (entry: Entry) =>
    update(entry.ticket.serverId, (queue) => ({
      active: queue.active.filter((candidate) => candidate !== entry),
      waiting: queue.waiting.filter((candidate) => candidate !== entry),
    }));

  const admit = Effect.fn("InferenceAdmission.admit")(function* (ticket: AdmissionTicket) {
    const entry = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const seq = yield* Ref.getAndUpdate(nextSeq, (value) => value + 1);
        const queued: Entry = {
          seq,
          ticket,
          enqueuedAt: yield* Clock.currentTimeMillis,
          granted: yield* Deferred.make<void>(),
        };
        const full = yield* Ref.get(queues).pipe(
          Effect.map((all) => (all.get(ticket.serverId)?.waiting.length ?? 0) >= MAX_WAITING),
        );
        if (full) return undefined;
        yield* update(ticket.serverId, (queue) => ({
          ...queue,
          waiting: [...queue.waiting, queued],
        }));
        return queued;
      }),
      (queued) => (queued === undefined ? Effect.void : remove(queued)),
    );
    if (entry === undefined) {
      return yield* new InferenceAdmissionError({
        reason: "queue_full",
        message: `${MAX_WAITING} requests are already waiting for this model server.`,
      });
    }
    yield* Deferred.await(entry.granted).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(MAX_WAIT_MS),
        orElse: () =>
          remove(entry).pipe(
            Effect.andThen(
              Effect.fail(
                new InferenceAdmissionError({
                  reason: "timed_out",
                  message: "No slot on this model server freed up within 10 minutes.",
                }),
              ),
            ),
          ),
      }),
    );
  });

  const getQueueStats = (serverId?: InferenceServerId): Effect.Effect<AdmissionQueueStats> =>
    Ref.get(queues).pipe(
      Effect.map((all) => {
        let activeCount = 0;
        let waitingCount = 0;
        let interactiveCount = 0;
        const inspect = (queue: ServerQueue) => {
          activeCount += queue.active.length;
          waitingCount += queue.waiting.length;
          for (const entry of queue.active) {
            if (entry.ticket.purpose === "interactive") interactiveCount += 1;
          }
          for (const entry of queue.waiting) {
            if (entry.ticket.purpose === "interactive") interactiveCount += 1;
          }
        };
        if (serverId !== undefined) {
          const queue = all.get(serverId);
          if (queue !== undefined) inspect(queue);
        } else {
          for (const queue of all.values()) inspect(queue);
        }
        return { activeCount, waitingCount, interactiveCount };
      }),
    );

  const getAllQueueStats = (): Effect.Effect<ReadonlyMap<InferenceServerId, AdmissionQueueStats>> =>
    Ref.get(queues).pipe(
      Effect.map((all) => {
        const statsMap = new Map<InferenceServerId, AdmissionQueueStats>();
        for (const [id, queue] of all.entries()) {
          let interactiveCount = 0;
          for (const entry of queue.active) {
            if (entry.ticket.purpose === "interactive") interactiveCount += 1;
          }
          for (const entry of queue.waiting) {
            if (entry.ticket.purpose === "interactive") interactiveCount += 1;
          }
          statsMap.set(id, {
            activeCount: queue.active.length,
            waitingCount: queue.waiting.length,
            interactiveCount,
          });
        }
        return statsMap;
      }),
    );

  return InferenceAdmission.of({ admit, getQueueStats, getAllQueueStats });
});

/**
 * Capacity is the configured maxConcurrency, else what the probe verified for the engine, else 1.
 * Queue state rides on the server's snapshot.
 */
export const layer = Layer.effect(
  InferenceAdmission,
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const registry = yield* InferenceServerRegistry.InferenceServerRegistry;
    return yield* makeWithOptions({
      capacity: Effect.fn("InferenceAdmission.capacity")(function* (serverId) {
        const configured = yield* settings.getSettings.pipe(
          Effect.map((current) => current.inferenceServers[serverId]?.maxConcurrency),
          Effect.orElseSucceed(() => undefined),
        );
        if (configured !== undefined) return configured;
        const snapshot = (yield* registry.current).find((candidate) => candidate.id === serverId);
        return snapshot?.maxConcurrentRequests ?? 1;
      }),
      publish: registry.publishGatewayQueue,
    });
  }),
);

export const __testing = { make: makeWithOptions };
