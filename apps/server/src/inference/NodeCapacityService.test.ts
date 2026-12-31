import { expect, it } from "@effect/vitest";
import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  type LocalComputeTelemetrySnapshot,
} from "@alstead/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as LocalComputeTelemetry from "./LocalComputeTelemetry.ts";
import * as NodeCapacityService from "./NodeCapacityService.ts";

const ollamaId = InferenceServerId.make("ollama");

const sampleTelemetrySnapshot: LocalComputeTelemetrySnapshot = {
  capturedAt: "2026-12-31T00:00:00.000Z",
  engine: "Apple Silicon · Ollama",
  isLocal: true,
  memory: {
    totalGb: 64,
    usedGb: 20,
    availableGb: 44,
    unifiedMemory: true,
    chip: "Apple M3 Max",
    pressure: "normal",
    platformKind: "apple-silicon",
  },
  loadedModels: [
    {
      serverId: ollamaId,
      modelId: "qwen3-coder:30b",
      sizeBytes: 18_500_000_000,
      sizeVramBytes: 18_500_000_000,
      engine: "Ollama",
    },
  ],
  availableModels: [
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      engine: "Ollama",
      modelId: "qwen3-coder:30b",
      sizeBytes: 18_500_000_000,
    },
  ],
  activeModel: {
    serverId: ollamaId,
    modelId: "qwen3-coder:30b",
    endpoint: "http://127.0.0.1:11434/v1",
    engine: "Ollama",
  },
  tokensPerSecond: 58.5,
  policy: DEFAULT_TASK_ROUTING_POLICY,
  latestReceipt: null,
};

const mockTelemetryLayer = Layer.mock(LocalComputeTelemetry.LocalComputeTelemetry)({
  getSnapshot: () => Effect.succeed(sampleTelemetrySnapshot),
});

it.effect("combines LocalComputeTelemetry and InferenceAdmission queue stats", () =>
  Effect.gen(function* () {
    const admission = yield* InferenceAdmission.__testing.make({
      capacity: () => Effect.succeed(1),
      publish: () => Effect.void,
    });

    const activeGate = yield* Deferred.make<void>();
    const activeAdmitted = yield* Deferred.make<void>();
    const activeFiber = yield* Effect.scoped(
      admission
        .admit({ serverId: ollamaId, purpose: "interactive" })
        .pipe(
          Effect.andThen(Deferred.succeed(activeAdmitted, undefined)),
          Effect.andThen(Deferred.await(activeGate)),
        ),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(activeAdmitted);

    const queuedGate = yield* Deferred.make<void>();
    const queuedFiber = yield* Effect.scoped(
      admission
        .admit({ serverId: ollamaId, purpose: "background" })
        .pipe(Effect.andThen(Deferred.await(queuedGate))),
    ).pipe(Effect.forkChild({ startImmediately: true }));

    const capacity = yield* NodeCapacityService.NodeCapacityService.pipe(
      Effect.provide(
        NodeCapacityService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              mockTelemetryLayer,
              Layer.succeed(InferenceAdmission.InferenceAdmission, admission),
            ),
          ),
        ),
      ),
    );

    const snapshot = yield* capacity.getCapacitySnapshot();
    expect(snapshot.telemetry).toEqual(sampleTelemetrySnapshot);
    expect(snapshot.activeQueueDepth).toBe(2);
    expect(snapshot.queuedRequests).toBe(1);
    expect(snapshot.activeModelResidency).toEqual(sampleTelemetrySnapshot.loadedModels);

    yield* Deferred.succeed(activeGate, undefined);
    yield* Deferred.succeed(queuedGate, undefined);
    yield* Fiber.join(activeFiber);
    yield* Fiber.join(queuedFiber);
  }),
);

it.effect("defaults queue stats cleanly to 0 when InferenceAdmission is not layered", () =>
  Effect.gen(function* () {
    const capacity = yield* NodeCapacityService.NodeCapacityService.pipe(
      Effect.provide(NodeCapacityService.layer.pipe(Layer.provide(mockTelemetryLayer))),
    );
    const snapshot = yield* capacity.getCapacitySnapshot();
    expect(snapshot.activeQueueDepth).toBe(0);
    expect(snapshot.queuedRequests).toBe(0);
    expect(snapshot.activeModelResidency).toEqual(sampleTelemetrySnapshot.loadedModels);
  }),
);
