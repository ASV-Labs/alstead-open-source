import {
  TASK_ROUTING_WS_METHODS,
  WS_METHODS,
  type AvailableLocalModel,
  type ClusterCapacityRouteAlternative,
  type ClusterCapacityRouteDecision,
  type ClusterCapacityRouteInput,
  type ClusterCapacityRouteVerdict,
  type ClusterNodeStatus,
  type ClusterNodeTelemetry,
  type ClusterSummarySnapshot,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type InferenceServerId,
  type LanModelSyncPullState,
  type LanSyncTokenResult,
  type NodeCapacitySnapshot,
  type SwitchLocalModelInput,
  type UnifiedMemoryTelemetry,
  type UnloadLocalModelInput,
} from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";

const GIB = 1024 ** 3;
const DEFAULT_KV_CONTEXT_TOKENS = 8_192;
const UNIFIED_RAM_RESERVE_GB = 2.0;
const DISCRETE_VRAM_RESERVE_GB = 1.0;

const round1 = (value: number): number => Math.max(0, Number(value.toFixed(1)));
const round2 = (value: number): number => Math.max(0, Number(value.toFixed(2)));

export const EMPTY_UNIFIED_MEMORY: UnifiedMemoryTelemetry = {
  totalGb: 0,
  usedGb: 0,
  availableGb: 0,
  unifiedMemory: false,
};

function hasDiscreteVram(memory: UnifiedMemoryTelemetry): boolean {
  return (
    memory.vramTotalGb !== undefined &&
    memory.vramUsedGb !== undefined &&
    Number.isFinite(memory.vramTotalGb) &&
    memory.vramTotalGb > 0
  );
}

function estimateModelWeightsGb(model: AvailableLocalModel): number {
  if (model.sizeBytes !== undefined && Number.isFinite(model.sizeBytes) && model.sizeBytes > 0) {
    return model.sizeBytes / GIB;
  }
  const match = /(?:^|[:\-_/@])(\d+(?:\.\d+)?)\s*b(?:$|[:\-_/@a-z])/i.exec(model.modelId);
  if (match !== null) {
    const billions = Number(match[1]);
    if (Number.isFinite(billions) && billions > 0) {
      return billions * 0.65;
    }
  }
  return 0;
}

function estimateKvCacheGb(weightsGb: number, contextTokens: number): number {
  const baseWeights = weightsGb > 0 ? weightsGb : 4;
  return Math.max(0.25, baseWeights * 0.03 * (contextTokens / DEFAULT_KV_CONTEXT_TOKENS));
}

function looksLikeVisionModel(model: AvailableLocalModel): boolean {
  if (model.vision === true) return true;
  return /(?:^|[:\-_/@])(vl|vision|llava|gemma4|gemma-4|pixtral|minicpm-v|internvl|moondream)(?:$|[:\-_/@\d])/i.test(
    model.modelId,
  );
}

export interface ClusterNodeBuildInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind?: EnvironmentMachineKind | undefined;
  readonly status: ClusterNodeStatus;
  readonly lastSeenAt: string | null;
  readonly isLocalHost: boolean;
  readonly capacity?: NodeCapacitySnapshot | null;
}

export function buildClusterNodeTelemetry(input: ClusterNodeBuildInput): ClusterNodeTelemetry {
  const capacity = input.capacity;
  if (!capacity) {
    return {
      environmentId: input.environmentId,
      label: input.label,
      ...(input.machineKind !== undefined ? { machineKind: input.machineKind } : {}),
      status: input.status,
      lastSeenAt: input.lastSeenAt,
      memory: EMPTY_UNIFIED_MEMORY,
      loadedModels: [],
      availableModels: [],
      activeModel: null,
      tokensPerSecond: null,
      activeQueueDepth: 0,
      isLocalHost: input.isLocalHost,
    };
  }
  return {
    environmentId: input.environmentId,
    label: input.label,
    ...(input.machineKind !== undefined ? { machineKind: input.machineKind } : {}),
    status: input.status,
    lastSeenAt: input.lastSeenAt,
    memory: capacity.telemetry.memory,
    loadedModels: capacity.activeModelResidency,
    availableModels: capacity.telemetry.availableModels,
    activeModel: capacity.telemetry.activeModel,
    tokensPerSecond: capacity.telemetry.tokensPerSecond,
    activeQueueDepth: capacity.activeQueueDepth,
    isLocalHost: input.isLocalHost,
  };
}

/**
 * Aggregates live per-node telemetry into a single `ClusterSummarySnapshot`.
 * Only online / degraded (reachable) nodes contribute to pooled memory capacity.
 */
export function aggregateClusterSummary(
  nodes: ReadonlyArray<ClusterNodeTelemetry>,
  capturedAt: string,
): ClusterSummarySnapshot {
  let onlineCount = 0;
  let offlineCount = 0;
  let totalUsableMemoryGb = 0;
  let usedMemoryGb = 0;
  let totalAvailableMemoryGb = 0;

  for (const node of nodes) {
    if (node.status === "offline") {
      offlineCount += 1;
      continue;
    }
    onlineCount += 1;
    if (hasDiscreteVram(node.memory)) {
      const vramTotal = node.memory.vramTotalGb ?? 0;
      const vramUsed = Math.min(vramTotal, Math.max(0, node.memory.vramUsedGb ?? 0));
      totalUsableMemoryGb += vramTotal;
      usedMemoryGb += vramUsed;
      totalAvailableMemoryGb += Math.max(0, vramTotal - vramUsed);
    } else {
      const total = Math.max(0, node.memory.totalGb);
      const used = Math.min(total, Math.max(0, node.memory.usedGb));
      const available = Math.max(0, node.memory.availableGb);
      totalUsableMemoryGb += total;
      usedMemoryGb += used;
      totalAvailableMemoryGb += available;
    }
  }

  return {
    capturedAt,
    onlineCount,
    offlineCount,
    totalUsableMemoryGb: round1(totalUsableMemoryGb),
    usedMemoryGb: round1(usedMemoryGb),
    totalAvailableMemoryGb: round1(totalAvailableMemoryGb),
    nodes: [...nodes],
  };
}

/**
 * Evaluates `"Is there room?"` across all online cluster nodes, ranking candidate
 * `(environmentId, serverId, modelId)` tuples by memory headroom, loaded residency,
 * queue depth, and optional local-host preference.
 */
export function routePromptCapacity(
  nodes: ReadonlyArray<ClusterNodeTelemetry>,
  input: ClusterCapacityRouteInput,
): ClusterCapacityRouteDecision {
  const ctxTokens = Math.max(
    1_024,
    Math.floor(input.requiredContextTokens ?? DEFAULT_KV_CONTEXT_TOKENS),
  );
  const preferLocal = input.preferLocal !== false;

  interface ScoredCandidate {
    readonly environmentId: EnvironmentId;
    readonly nodeLabel: string;
    readonly serverId: InferenceServerId;
    readonly modelId: string;
    readonly headroomGb: number;
    readonly requiredGb: number;
    readonly verdict: ClusterCapacityRouteVerdict;
    readonly alreadyResident: boolean;
    readonly activeQueueDepth: number;
    readonly score: number;
  }

  const scored: Array<ScoredCandidate> = [];

  for (const node of nodes) {
    if (node.status === "offline") continue;
    const discrete = hasDiscreteVram(node.memory);
    const rawAvailableGb = discrete
      ? Math.max(0, (node.memory.vramTotalGb ?? 0) - (node.memory.vramUsedGb ?? 0))
      : Math.max(0, node.memory.availableGb);
    const reserveGb = discrete ? DISCRETE_VRAM_RESERVE_GB : UNIFIED_RAM_RESERVE_GB;
    const availableHeadroomGb = round2(Math.max(0, rawAvailableGb - reserveGb));

    for (const model of node.availableModels) {
      if (input.preferredModelId !== undefined && model.modelId !== input.preferredModelId) {
        continue;
      }
      if (input.hasImageAttachments === true && !looksLikeVisionModel(model)) {
        continue;
      }

      const alreadyResident = node.loadedModels.some(
        (loaded) => loaded.serverId === model.serverId && loaded.modelId === model.modelId,
      );
      const fullWeightsGb = estimateModelWeightsGb(model);
      const weightsGb = alreadyResident ? 0 : fullWeightsGb;
      const kvCacheGb = estimateKvCacheGb(fullWeightsGb, ctxTokens);
      const requiredGb = round2(weightsGb + kvCacheGb);

      let verdict: ClusterCapacityRouteVerdict = "allow";
      if (!alreadyResident && requiredGb > availableHeadroomGb) {
        verdict = "downgrade";
      } else if (
        node.memory.pressure === "critical" &&
        !alreadyResident &&
        requiredGb > availableHeadroomGb * 0.7
      ) {
        verdict = "downgrade";
      } else if (
        node.memory.pressure === "critical" ||
        requiredGb > availableHeadroomGb * 0.85 ||
        (node.memory.pressure === "warn" &&
          !alreadyResident &&
          requiredGb > availableHeadroomGb * 0.7)
      ) {
        verdict = "warn";
      }

      const verdictScore = verdict === "allow" ? 1_000 : verdict === "warn" ? 350 : 0;
      const residencyBonus = alreadyResident ? 250 : 0;
      const localBonus = preferLocal && node.isLocalHost ? 30 : 0;
      const queuePenalty = node.activeQueueDepth * 70;
      const headroomBonus = Math.min(200, Math.max(-200, availableHeadroomGb - requiredGb));
      const score = round2(
        verdictScore + residencyBonus + localBonus + headroomBonus - queuePenalty,
      );

      scored.push({
        environmentId: node.environmentId,
        nodeLabel: node.label,
        serverId: model.serverId,
        modelId: model.modelId,
        headroomGb: availableHeadroomGb,
        requiredGb,
        verdict,
        alreadyResident,
        activeQueueDepth: node.activeQueueDepth,
        score,
      });
    }
  }

  // Hermes-safe copy + .sort(), never .toSorted()
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const alternatives: ReadonlyArray<ClusterCapacityRouteAlternative> = ranked
    .slice(0, 5)
    .map((c) => ({
      environmentId: c.environmentId,
      serverId: c.serverId,
      modelId: c.modelId,
      headroomGb: c.headroomGb,
      verdict: c.verdict,
    }));

  const best = ranked[0];
  if (best === undefined || best.verdict === "downgrade") {
    const onlineNodes = nodes.filter((n) => n.status !== "offline");
    const maxHeadroom = onlineNodes.reduce((max, n) => {
      const avail = hasDiscreteVram(n.memory)
        ? Math.max(
            0,
            (n.memory.vramTotalGb ?? 0) - (n.memory.vramUsedGb ?? 0) - DISCRETE_VRAM_RESERVE_GB,
          )
        : Math.max(0, n.memory.availableGb - UNIFIED_RAM_RESERVE_GB);
      return Math.max(max, round2(avail));
    }, 0);

    // When preferredModelId does not fit (or is unavailable), still surface fitting smaller-model
    // alternatives across online cluster nodes so callers can offer one-click fallback.
    let fallbackAlternatives: ReadonlyArray<ClusterCapacityRouteAlternative> = alternatives;
    if (input.preferredModelId !== undefined && onlineNodes.length > 0) {
      const fallbackDecision = routePromptCapacity(nodes, {
        prompt: input.prompt,
        ...(input.hasImageAttachments !== undefined
          ? { hasImageAttachments: input.hasImageAttachments }
          : {}),
        ...(input.requiredContextTokens !== undefined
          ? { requiredContextTokens: input.requiredContextTokens }
          : {}),
        ...(input.preferLocal !== undefined ? { preferLocal: input.preferLocal } : {}),
      });
      const fittingAlts = fallbackDecision.alternatives.filter((a) => a.verdict !== "downgrade");
      if (fittingAlts.length > 0) {
        fallbackAlternatives = fittingAlts;
      }
    }

    if (best === undefined) {
      return {
        fits: false,
        selectedEnvironmentId: null,
        reason:
          onlineNodes.length === 0
            ? "No online cluster nodes are available."
            : input.preferredModelId !== undefined
              ? `Model "${input.preferredModelId}" is not available or has insufficient headroom on any online cluster node.`
              : input.hasImageAttachments === true
                ? "No vision-capable model is available on any online cluster node."
                : "No local model candidates are available on online cluster nodes.",
        availableHeadroomGb: maxHeadroom,
        estimatedRequiredGb: 0,
        alternatives: fallbackAlternatives,
      };
    }

    return {
      fits: false,
      selectedEnvironmentId: null,
      reason: `Insufficient headroom across online cluster nodes for ${best.modelId} (needs ${best.requiredGb} GB, best available ${best.headroomGb} GB on ${best.nodeLabel}).`,
      availableHeadroomGb: best.headroomGb,
      estimatedRequiredGb: best.requiredGb,
      alternatives: fallbackAlternatives,
    };
  }

  return {
    fits: true,
    selectedEnvironmentId: best.environmentId,
    selectedServerId: best.serverId,
    selectedModelId: best.modelId,
    reason: `${best.nodeLabel} (${best.modelId}): ${
      best.alreadyResident ? "already resident in memory" : `${best.requiredGb} GB required`
    }, ${best.headroomGb} GB headroom, queue depth ${best.activeQueueDepth}.`,
    availableHeadroomGb: best.headroomGb,
    estimatedRequiredGb: best.requiredGb,
    alternatives,
  };
}

export interface ClusterNodeDescriptor {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind?: EnvironmentMachineKind | undefined;
  readonly isLocalHost: boolean;
  readonly connected: boolean;
  readonly lastSeenAt: string | null;
}

export interface LanModelSyncDispatchInput {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceBaseUrl: string;
  readonly targetEnvironmentId: EnvironmentId;
  readonly tag: string;
}

export interface LanModelSyncDispatchResult {
  readonly tokenResult: LanSyncTokenResult;
  readonly pullState: LanModelSyncPullState;
}

/**
 * Fetches live `NodeCapacitySnapshot`s across all registered cluster environments via
 * `EnvironmentRegistry` and aggregates them into `ClusterSummarySnapshot`.
 */
export const collectClusterSummary = Effect.fn("ClusterCoordinator.collectClusterSummary")(
  function* (descriptors: ReadonlyArray<ClusterNodeDescriptor>) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    const nodes = yield* Effect.forEach(
      descriptors,
      (desc) => {
        if (!desc.connected) {
          return Effect.succeed(
            buildClusterNodeTelemetry({
              environmentId: desc.environmentId,
              label: desc.label,
              machineKind: desc.machineKind,
              status: "offline",
              lastSeenAt: desc.lastSeenAt,
              isLocalHost: desc.isLocalHost,
              capacity: null,
            }),
          );
        }
        return registry
          .run(
            desc.environmentId,
            requestGuarded(TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot, {}),
          )
          .pipe(
            Effect.map((capacity) =>
              buildClusterNodeTelemetry({
                environmentId: desc.environmentId,
                label: desc.label,
                machineKind: desc.machineKind,
                status: "online",
                lastSeenAt: capacity.telemetry.capturedAt,
                isLocalHost: desc.isLocalHost,
                capacity,
              }),
            ),
            Effect.orElseSucceed(() =>
              buildClusterNodeTelemetry({
                environmentId: desc.environmentId,
                label: desc.label,
                machineKind: desc.machineKind,
                status: "degraded",
                lastSeenAt: desc.lastSeenAt,
                isLocalHost: desc.isLocalHost,
                capacity: null,
              }),
            ),
          );
      },
      { concurrency: "unbounded" },
    );

    return aggregateClusterSummary(nodes, nowIso);
  },
);

/**
 * Collects live cluster telemetry across connected environments and evaluates `"Is there room?"`
 * per-prompt capacity routing across all online nodes.
 */
export const collectAndRoutePromptCapacity = Effect.fn(
  "ClusterCoordinator.collectAndRoutePromptCapacity",
)(function* (descriptors: ReadonlyArray<ClusterNodeDescriptor>, input: ClusterCapacityRouteInput) {
  const summary = yield* collectClusterSummary(descriptors);
  return {
    summary,
    decision: routePromptCapacity(summary.nodes, input),
  };
});

/**
 * Remotely loads/switches a local model on a target `EnvironmentId` without switching sessions.
 */
export const dispatchRemoteSwitchModel = Effect.fn("ClusterCoordinator.dispatchRemoteSwitchModel")(
  function* (environmentId: EnvironmentId, input: SwitchLocalModelInput) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      environmentId,
      requestGuarded(TASK_ROUTING_WS_METHODS.localComputeSwitchModel, input),
    );
  },
);

/**
 * Remotely unloads a local model from a target `EnvironmentId` without switching sessions.
 */
export const dispatchRemoteUnloadModel = Effect.fn("ClusterCoordinator.dispatchRemoteUnloadModel")(
  function* (environmentId: EnvironmentId, input: UnloadLocalModelInput) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      environmentId,
      requestGuarded(TASK_ROUTING_WS_METHODS.localComputeUnloadModel, input),
    );
  },
);

/**
 * Orchestrates peer-to-peer LAN model sync across two paired `EnvironmentId`s:
 * 1. Requests a short-lived tag-scoped HMAC token from `sourceEnvironmentId`.
 * 2. Instructs `targetEnvironmentId` to pull & verify the model from `sourceBaseUrl`.
 */
export const initiateLanModelSync = Effect.fn("ClusterCoordinator.initiateLanModelSync")(function* (
  input: LanModelSyncDispatchInput,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const tokenResult = yield* registry.run(
    input.sourceEnvironmentId,
    requestGuarded(WS_METHODS.localModelsIssueLanSyncToken, { tag: input.tag }),
  );
  const pullState = yield* registry.run(
    input.targetEnvironmentId,
    requestGuarded(WS_METHODS.localModelsPullFromPeer, {
      sourceBaseUrl: input.sourceBaseUrl,
      tag: input.tag,
      transferToken: tokenResult.token,
    }),
  );
  return { tokenResult, pullState } satisfies LanModelSyncDispatchResult;
});
