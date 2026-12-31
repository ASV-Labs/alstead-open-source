import { expect, it } from "@effect/vitest";
import { type InferenceRequestPurpose, InferenceServerId, ThreadId } from "@alstead/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as InferenceAdmission from "./InferenceAdmission.ts";

const server = InferenceServerId.make("rtx");

const setup = (capacity = 1) =>
  Effect.gen(function* () {
    const published = yield* Ref.make<ReadonlyArray<InferenceAdmission.AdmissionQueue | undefined>>(
      [],
    );
    const admission = yield* InferenceAdmission.__testing.make({
      capacity: () => Effect.succeed(capacity),
      publish: (_serverId, queue) => Ref.update(published, (all) => [...all, queue]),
    });
    const order: Array<string> = [];
    /** Starts a request that holds its permit until `done` completes. */
    const request = (name: string, purpose: InferenceRequestPurpose) =>
      Effect.gen(function* () {
        const admitted = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const fiber = yield* Effect.scoped(
          admission
            .admit({ serverId: server, purpose, threadId: ThreadId.make(`thread-${name}`) })
            .pipe(
              Effect.andThen(Effect.sync(() => order.push(name))),
              Effect.andThen(Deferred.succeed(admitted, undefined)),
              Effect.andThen(Deferred.await(done)),
            ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        return { admitted, done, fiber };
      });
    const lastQueue = Ref.get(published).pipe(Effect.map((all) => all.at(-1)));
    return { admission, request, order, lastQueue };
  });

it.effect("serves interactive before scheduled before background, FIFO within a class", () =>
  Effect.gen(function* () {
    const { request, order, lastQueue } = yield* setup(1);
    const holder = yield* request("holder", "background");
    yield* Deferred.await(holder.admitted);
    const background = yield* request("background", "background");
    const scheduled = yield* request("scheduled", "scheduled");
    const first = yield* request("first", "interactive");
    const second = yield* request("second", "interactive");
    expect(yield* lastQueue).toEqual({
      capacity: 1,
      active: [{ threadId: "thread-holder", purpose: "background" }],
      waiting: [
        { threadId: "thread-first", purpose: "interactive", position: 1 },
        { threadId: "thread-second", purpose: "interactive", position: 2 },
        { threadId: "thread-scheduled", purpose: "scheduled", position: 3 },
        { threadId: "thread-background", purpose: "background", position: 4 },
      ],
    });
    for (const [releasing, next] of [
      [holder, first],
      [first, second],
      [second, scheduled],
      [scheduled, background],
    ] as const) {
      yield* Deferred.succeed(releasing.done, undefined);
      yield* Deferred.await(next.admitted);
    }
    yield* Deferred.succeed(background.done, undefined);
    yield* Fiber.join(background.fiber);
    expect(order).toEqual(["holder", "first", "second", "scheduled", "background"]);
    expect(yield* lastQueue).toEqual({ capacity: 1, active: [], waiting: [] });
  }),
);

it.effect("promotes background work that has waited past the aging threshold", () =>
  Effect.gen(function* () {
    const { request, order } = yield* setup(1);
    const holder = yield* request("holder", "interactive");
    yield* Deferred.await(holder.admitted);
    const background = yield* request("background", "background");
    yield* TestClock.adjust(InferenceAdmission.AGING_MS);
    const interactive = yield* request("interactive", "interactive");
    yield* Deferred.succeed(holder.done, undefined);
    yield* Deferred.await(background.admitted);
    yield* Deferred.succeed(background.done, undefined);
    yield* Deferred.await(interactive.admitted);
    expect(order).toEqual(["holder", "background", "interactive"]);
  }),
);

it.effect("frees a queued slot on cancel and a held permit when its scope closes", () =>
  Effect.gen(function* () {
    const { admission, request, lastQueue } = yield* setup(1);
    const scope = yield* Scope.make();
    yield* admission.admit({ serverId: server, purpose: "interactive" }).pipe(Scope.provide(scope));
    expect((yield* lastQueue)?.active).toHaveLength(1);
    const cancelled = yield* request("cancelled", "interactive");
    expect((yield* lastQueue)?.waiting).toHaveLength(1);
    yield* Fiber.interrupt(cancelled.fiber);
    expect((yield* lastQueue)?.waiting).toEqual([]);

    const next = yield* request("next", "background");
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.await(next.admitted);
  }),
);

it.effect("refuses beyond the queue bound and gives up after the max wait", () =>
  Effect.gen(function* () {
    const { admission, request, lastQueue } = yield* setup(1);
    const holder = yield* request("holder", "interactive");
    yield* Deferred.await(holder.admitted);
    const waiters = yield* Effect.forEach(
      Array.from({ length: InferenceAdmission.MAX_WAITING }, (_, index) => index),
      (index) => request(`waiter-${index}`, "background"),
    );
    const full = yield* Effect.scoped(
      admission.admit({ serverId: server, purpose: "interactive" }),
    ).pipe(Effect.flip);
    expect(full.reason).toBe("queue_full");

    yield* TestClock.adjust(InferenceAdmission.MAX_WAIT_MS);
    const timedOut = yield* Fiber.await(waiters[0]!.fiber);
    expect(Exit.isFailure(timedOut)).toBe(true);
    expect((yield* lastQueue)?.waiting).toEqual([]);
  }),
);

it.effect("the last queue published is the latest, even when publishes race", () =>
  Effect.gen(function* () {
    const published = yield* Ref.make<ReadonlyArray<InferenceAdmission.AdmissionQueue>>([]);
    const calls = yield* Ref.make(0);
    const firstPublishing = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const bothOut = yield* Deferred.make<void>();
    const admission = yield* InferenceAdmission.__testing.make({
      capacity: () => Effect.succeed(1),
      // The first publish stalls before it goes out, as a busy broadcast can, while a second
      // change lands.
      publish: (_serverId, queue) =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(calls, (count) => count + 1)) === 0) {
            yield* Deferred.succeed(firstPublishing, undefined);
            yield* Deferred.await(releaseFirst);
          }
          const out = yield* Ref.updateAndGet(published, (all) => [...all, queue]);
          if (out.length === 2) yield* Deferred.succeed(bothOut, undefined);
        }),
    });
    const admit = (purpose: InferenceRequestPurpose) =>
      Effect.scoped(
        admission.admit({ serverId: server, purpose }).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* admit("interactive");
    yield* Deferred.await(firstPublishing);
    yield* admit("background");
    yield* Deferred.succeed(releaseFirst, undefined);
    yield* Deferred.await(bothOut);
    expect((yield* Ref.get(published)).at(-1)).toEqual({
      capacity: 1,
      active: [{ purpose: "interactive" }],
      waiting: [{ purpose: "background", position: 1 }],
    });
  }),
);

it.effect("reports accurate active, waiting, and interactive counts via getQueueStats", () =>
  Effect.gen(function* () {
    const { admission, request } = yield* setup(1);
    expect(yield* admission.getQueueStats!(server)).toEqual({
      activeCount: 0,
      waitingCount: 0,
      interactiveCount: 0,
    });
    const bg = yield* request("bg", "background");
    yield* Deferred.await(bg.admitted);
    expect(yield* admission.getQueueStats!(server)).toEqual({
      activeCount: 1,
      waitingCount: 0,
      interactiveCount: 0,
    });
    const interactive = yield* request("chat", "interactive");
    expect(yield* admission.getQueueStats!(server)).toEqual({
      activeCount: 1,
      waitingCount: 1,
      interactiveCount: 1,
    });
    yield* Deferred.succeed(bg.done, undefined);
    yield* Deferred.await(interactive.admitted);
    expect(yield* admission.getQueueStats!(server)).toEqual({
      activeCount: 1,
      waitingCount: 0,
      interactiveCount: 1,
    });
    yield* Deferred.succeed(interactive.done, undefined);
    yield* Fiber.join(interactive.fiber);
    expect(yield* admission.getQueueStats!(server)).toEqual({
      activeCount: 0,
      waitingCount: 0,
      interactiveCount: 0,
    });
  }),
);

it.effect("orders interactive ahead of persistent, and persistent ahead of background", () =>
  Effect.gen(function* () {
    const { order, request } = yield* setup(1);
    const holder = yield* request("holder", "background");
    yield* Deferred.await(holder.admitted);

    const bg = yield* request("bg", "background");
    const persistent = yield* request("persistent", "persistent");
    const chat = yield* request("chat", "interactive");

    yield* Deferred.succeed(holder.done, undefined);
    yield* Deferred.await(chat.admitted);
    yield* Deferred.succeed(chat.done, undefined);
    yield* Deferred.await(persistent.admitted);
    yield* Deferred.succeed(persistent.done, undefined);
    yield* Deferred.await(bg.admitted);
    yield* Deferred.succeed(bg.done, undefined);

    yield* Effect.all(
      [holder, chat, persistent, bg].map((r) => Fiber.join(r.fiber)),
      {
        discard: true,
      },
    );
    expect(order).toEqual(["holder", "chat", "persistent", "bg"]);
  }),
);

it("evaluates pre-flight Unified Memory and discrete VRAM model-fit guardrails accurately", () => {
  const GIB = 1024 ** 3;
  // Oversized 42 GB model on 32 GB Unified RAM with 18 GB free -> downgrade
  const oversized = InferenceAdmission.evaluateMemoryFitGuardrail({
    model: {
      id: "deepseek-r1:70b",
      sizeBytes: 42 * GIB,
      servedContextWindow: 32_768,
    },
    memory: {
      totalGb: 32,
      availableGb: 18,
      pressure: "normal",
      unifiedMemory: true,
    },
  });
  expect(oversized.action).toBe("downgrade");
  expect(oversized.fit).toBe(false);
  expect(oversized.reason).toContain("exceeds available memory headroom");

  // Compact 5 GB model with 24 GB free -> allow
  const fits = InferenceAdmission.evaluateMemoryFitGuardrail({
    model: {
      id: "qwen3:8b",
      sizeBytes: 5 * GIB,
      servedContextWindow: 32_768,
    },
    memory: {
      totalGb: 64,
      availableGb: 24,
      pressure: "normal",
      unifiedMemory: true,
    },
  });
  expect(fits.action).toBe("allow");
  expect(fits.fit).toBe(true);

  // Critical pressure with already-resident model -> warn (does not force eviction)
  const residentCritical = InferenceAdmission.evaluateMemoryFitGuardrail({
    model: {
      id: "qwen3-coder:30b",
      sizeBytes: 18 * GIB,
      servedContextWindow: 32_768,
    },
    memory: {
      totalGb: 32,
      availableGb: 4,
      pressure: "critical",
      unifiedMemory: true,
    },
    alreadyResident: true,
  });
  expect(residentCritical.action).toBe("warn");
  expect(residentCritical.fit).toBe(true);

  // Discrete NVIDIA 12 GB VRAM (2 GB used -> 9 GB headroom) with 14 GB model -> downgrade
  const nvidiaOversized = InferenceAdmission.evaluateMemoryFitGuardrail({
    model: {
      id: "qwen3:32b",
      sizeBytes: 14 * GIB,
      servedContextWindow: 16_384,
    },
    memory: {
      totalGb: 64,
      availableGb: 48,
      vramTotalGb: 12,
      vramUsedGb: 2,
      pressure: "normal",
      unifiedMemory: false,
    },
  });
  expect(nvidiaOversized.action).toBe("downgrade");
  expect(nvidiaOversized.availableHeadroomGb).toBe(9);

  const footprint = InferenceAdmission.estimateModelMemoryFootprintGb({
    model: { id: "qwen3:8b", sizeBytes: 5 * GIB, servedContextWindow: 8192 },
  });
  expect(footprint.weightsGb).toBe(5);
  expect(footprint.kvCacheGb).toBeGreaterThan(0);
  expect(footprint.totalGb).toBe(Number((footprint.weightsGb + footprint.kvCacheGb).toFixed(2)));
});

it.effect("reports per-server queue stats via getAllQueueStats", () =>
  Effect.gen(function* () {
    const serverA = InferenceServerId.make("server-a");
    const serverB = InferenceServerId.make("server-b");
    const admission = yield* InferenceAdmission.__testing.make({
      capacity: () => Effect.succeed(1),
      publish: () => Effect.void,
    });
    const gateA = yield* Deferred.make<void>();
    const admittedA = yield* Deferred.make<void>();
    const fiberA = yield* Effect.scoped(
      admission
        .admit({ serverId: serverA, purpose: "interactive" })
        .pipe(
          Effect.andThen(Deferred.succeed(admittedA, undefined)),
          Effect.andThen(Deferred.await(gateA)),
        ),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(admittedA);

    const gateB = yield* Deferred.make<void>();
    const admittedB = yield* Deferred.make<void>();
    const fiberB = yield* Effect.scoped(
      admission
        .admit({ serverId: serverB, purpose: "background" })
        .pipe(
          Effect.andThen(Deferred.succeed(admittedB, undefined)),
          Effect.andThen(Deferred.await(gateB)),
        ),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(admittedB);

    const allStats = yield* admission.getAllQueueStats!();
    expect(allStats.get(serverA)).toEqual({
      activeCount: 1,
      waitingCount: 0,
      interactiveCount: 1,
    });
    expect(allStats.get(serverB)).toEqual({
      activeCount: 1,
      waitingCount: 0,
      interactiveCount: 0,
    });

    yield* Deferred.succeed(gateA, undefined);
    yield* Deferred.succeed(gateB, undefined);
    yield* Fiber.join(fiberA);
    yield* Fiber.join(fiberB);
  }),
);
