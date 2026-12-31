import {
  TASK_ROUTING_WS_METHODS,
  WS_METHODS,
  type ClusterNodeTelemetry,
  type ClusterSummarySnapshot,
  type EnvironmentId,
  type InferenceServerId,
} from "@alstead/contracts";
import type { Atom } from "effect/reactivity";

import {
  aggregateClusterSummary,
  buildClusterNodeTelemetry,
  routePromptCapacity,
  type ClusterNodeBuildInput,
} from "../cluster/ClusterCoordinator.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export interface LanSyncCandidate {
  readonly tag: string;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceLabel: string;
  readonly sizeBytes?: number;
}

export function createClusterTelemetryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const getCapacitySnapshotCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:get-capacity-snapshot",
    tag: TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId }) => environmentId,
    },
  });

  const switchRemoteModelCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:switch-remote-model",
    tag: TASK_ROUTING_WS_METHODS.localComputeSwitchModel,
  });

  const unloadRemoteModelCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:unload-remote-model",
    tag: TASK_ROUTING_WS_METHODS.localComputeUnloadModel,
  });

  const issueLanSyncTokenCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:issue-lan-sync-token",
    tag: WS_METHODS.localModelsIssueLanSyncToken,
  });

  const pullFromPeerCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:pull-from-peer",
    tag: WS_METHODS.localModelsPullFromPeer,
  });

  const getPeerPullStatusCommand = createEnvironmentRpcCommand(runtime, {
    label: "cluster:get-peer-pull-status",
    tag: WS_METHODS.localModelsGetPeerPullStatus,
  });

  return {
    getCapacitySnapshotCommand,
    switchRemoteModelCommand,
    unloadRemoteModelCommand,
    issueLanSyncTokenCommand,
    pullFromPeerCommand,
    getPeerPullStatusCommand,
  };
}

/**
 * Formats a compact header summary badge (`N nodes · X/Y GB pooled`) when more than one
 * online node is connected in the cluster, or `null` for single-node / offline setups.
 */
export function formatClusterPoolBadge(
  summary: ClusterSummarySnapshot | null | undefined,
): string | null {
  if (!summary || summary.onlineCount <= 1) {
    return null;
  }
  const used = Math.round(summary.usedMemoryGb);
  const total = Math.round(summary.totalUsableMemoryGb);
  return `${summary.onlineCount} nodes · ${used}/${total} GB pooled`;
}

export function deriveClusterSummaryFromNodes(
  inputs: ReadonlyArray<ClusterNodeBuildInput>,
  capturedAt: string,
): ClusterSummarySnapshot {
  const nodes = inputs.map((item) => buildClusterNodeTelemetry(item));
  return aggregateClusterSummary(nodes, capturedAt);
}

/**
 * Finds models installed on other online nodes that are not yet installed on `targetEnvironmentId`,
 * enabling 1-click "Sync to this node over LAN".
 */
export function findLanSyncCandidates(
  summary: ClusterSummarySnapshot,
  targetEnvironmentId: EnvironmentId,
): ReadonlyArray<LanSyncCandidate> {
  const targetNode = summary.nodes.find((n) => n.environmentId === targetEnvironmentId);
  const targetInstalled = new Set((targetNode?.availableModels ?? []).map((m) => m.modelId));
  const seenTags = new Set<string>();
  const candidates: Array<LanSyncCandidate> = [];

  for (const node of summary.nodes) {
    if (node.environmentId === targetEnvironmentId || node.status === "offline") continue;
    for (const model of node.availableModels) {
      if (targetInstalled.has(model.modelId) || seenTags.has(model.modelId)) continue;
      seenTags.add(model.modelId);
      candidates.push({
        tag: model.modelId,
        sourceEnvironmentId: node.environmentId,
        sourceLabel: node.label,
        ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
      });
    }
  }

  return candidates;
}

export interface RemoteModelTarget {
  readonly environmentId: EnvironmentId;
  readonly nodeLabel: string;
  readonly serverId: InferenceServerId;
  readonly modelId: string;
  readonly loaded: boolean;
}

export function listClusterModelTargets(
  nodes: ReadonlyArray<ClusterNodeTelemetry>,
): ReadonlyArray<RemoteModelTarget> {
  const result: Array<RemoteModelTarget> = [];
  for (const node of nodes) {
    if (node.status === "offline") continue;
    const loadedSet = new Set(node.loadedModels.map((m) => `${m.serverId}\u0000${m.modelId}`));
    for (const model of node.availableModels) {
      result.push({
        environmentId: node.environmentId,
        nodeLabel: node.label,
        serverId: model.serverId,
        modelId: model.modelId,
        loaded: loadedSet.has(`${model.serverId}\u0000${model.modelId}`),
      });
    }
  }
  return result;
}

export { aggregateClusterSummary, buildClusterNodeTelemetry, routePromptCapacity };
