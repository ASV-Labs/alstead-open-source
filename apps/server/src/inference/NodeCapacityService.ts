/**
 * NodeCapacityService — combines live host compute telemetry (`LocalComputeTelemetry`) with
 * live gateway queue pressure (`InferenceAdmission`) to serve `localCompute.getCapacitySnapshot`.
 *
 * @module inference/NodeCapacityService
 */
import type { NodeCapacitySnapshot } from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as LocalComputeTelemetry from "./LocalComputeTelemetry.ts";

export class NodeCapacityService extends Context.Service<
  NodeCapacityService,
  {
    readonly getCapacitySnapshot: () => Effect.Effect<NodeCapacitySnapshot>;
  }
>()("@alstead/server/inference/NodeCapacityService") {}

export const makeWith = () =>
  Effect.gen(function* () {
    const telemetryService = yield* LocalComputeTelemetry.LocalComputeTelemetry;
    const admissionOption = yield* Effect.serviceOption(InferenceAdmission.InferenceAdmission);

    const getCapacitySnapshot = Effect.fn("NodeCapacityService.getCapacitySnapshot")(function* () {
      const queueStatsEffect: Effect.Effect<InferenceAdmission.AdmissionQueueStats> =
        Option.isSome(admissionOption) && admissionOption.value.getQueueStats !== undefined
          ? admissionOption.value.getQueueStats()
          : Effect.succeed({ activeCount: 0, waitingCount: 0, interactiveCount: 0 });

      const [telemetry, queueStats] = yield* Effect.all(
        [telemetryService.getSnapshot(), queueStatsEffect],
        { concurrency: "unbounded" },
      );

      const activeQueueDepth = Math.max(
        0,
        Math.floor(queueStats.activeCount + queueStats.waitingCount),
      );
      const queuedRequests = Math.max(0, Math.floor(queueStats.waitingCount));

      return {
        telemetry,
        activeQueueDepth,
        queuedRequests,
        activeModelResidency: telemetry.loadedModels,
      } satisfies NodeCapacitySnapshot;
    });

    return NodeCapacityService.of({
      getCapacitySnapshot,
    });
  });

export const layer = Layer.effect(NodeCapacityService, makeWith());
