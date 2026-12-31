import {
  DEFAULT_TASK_ROUTING_POLICY,
  EnvironmentId,
  InferenceServerId,
  type ClusterSummarySnapshot,
} from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveClusterSummaryFromNodes,
  findLanSyncCandidates,
  formatClusterPoolBadge,
  listClusterModelTargets,
} from "./clusterTelemetry.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const srvA = InferenceServerId.make("ollama-a");
const srvB = InferenceServerId.make("ollama-b");

describe("clusterTelemetry", () => {
  const summary: ClusterSummarySnapshot = deriveClusterSummaryFromNodes(
    [
      {
        environmentId: envA,
        label: "Studio Mac",
        status: "online",
        lastSeenAt: "2026-12-31T00:00:00.000Z",
        isLocalHost: true,
        capacity: {
          telemetry: {
            capturedAt: "2026-12-31T00:00:00.000Z",
            engine: "Apple Silicon · Ollama",
            isLocal: true,
            memory: {
              totalGb: 128,
              usedGb: 40,
              availableGb: 88,
              unifiedMemory: true,
            },
            loadedModels: [{ serverId: srvA, modelId: "qwen3-coder:30b" }],
            availableModels: [
              {
                serverId: srvA,
                serverName: "Ollama",
                baseUrl: "http://127.0.0.1:11434/v1",
                modelId: "qwen3-coder:30b",
                sizeBytes: 18_000_000_000,
              },
              {
                serverId: srvA,
                serverName: "Ollama",
                baseUrl: "http://127.0.0.1:11434/v1",
                modelId: "gemma4:26b",
                sizeBytes: 16_000_000_000,
              },
            ],
            activeModel: {
              serverId: srvA,
              modelId: "qwen3-coder:30b",
              endpoint: "http://127.0.0.1:11434/v1",
            },
            tokensPerSecond: 64,
            policy: DEFAULT_TASK_ROUTING_POLICY,
            latestReceipt: null,
          },
          activeQueueDepth: 0,
          queuedRequests: 0,
          activeModelResidency: [{ serverId: srvA, modelId: "qwen3-coder:30b" }],
        },
      },
      {
        environmentId: envB,
        label: "Linux Workstation",
        status: "online",
        lastSeenAt: "2026-12-31T00:00:00.000Z",
        isLocalHost: false,
        capacity: {
          telemetry: {
            capturedAt: "2026-12-31T00:00:00.000Z",
            engine: "NVIDIA RTX 4090 · Ollama",
            isLocal: true,
            memory: {
              totalGb: 64,
              usedGb: 16,
              availableGb: 48,
              unifiedMemory: false,
              vramTotalGb: 24,
              vramUsedGb: 8,
            },
            loadedModels: [],
            availableModels: [
              {
                serverId: srvB,
                serverName: "Ollama",
                baseUrl: "http://127.0.0.1:11434/v1",
                modelId: "qwen3:8b",
                sizeBytes: 5_000_000_000,
              },
            ],
            activeModel: null,
            tokensPerSecond: null,
            policy: DEFAULT_TASK_ROUTING_POLICY,
            latestReceipt: null,
          },
          activeQueueDepth: 1,
          queuedRequests: 0,
          activeModelResidency: [],
        },
      },
    ],
    "2026-12-31T00:00:00.000Z",
  );

  it("formats pooled cluster memory badge only when >1 node is online", () => {
    expect(formatClusterPoolBadge(summary)).toBe("2 nodes · 48/152 GB pooled");
    expect(
      formatClusterPoolBadge({
        ...summary,
        onlineCount: 1,
        nodes: [summary.nodes[0]!],
      }),
    ).toBeNull();
  });

  it("identifies missing models eligible for LAN sync onto a target node", () => {
    const syncToLinux = findLanSyncCandidates(summary, envB);
    expect(syncToLinux.map((c) => c.tag)).toEqual(["qwen3-coder:30b", "gemma4:26b"]);
    expect(syncToLinux[0]?.sourceEnvironmentId).toBe(envA);

    const syncToMac = findLanSyncCandidates(summary, envA);
    expect(syncToMac.map((c) => c.tag)).toEqual(["qwen3:8b"]);
  });

  it("lists remote model targets with residency state", () => {
    const targets = listClusterModelTargets(summary.nodes);
    expect(targets).toHaveLength(3);
    expect(targets[0]).toMatchObject({
      environmentId: envA,
      modelId: "qwen3-coder:30b",
      loaded: true,
    });
    expect(targets[1]).toMatchObject({
      environmentId: envA,
      modelId: "gemma4:26b",
      loaded: false,
    });
    expect(targets[2]).toMatchObject({
      environmentId: envB,
      modelId: "qwen3:8b",
      loaded: false,
    });
  });
});
