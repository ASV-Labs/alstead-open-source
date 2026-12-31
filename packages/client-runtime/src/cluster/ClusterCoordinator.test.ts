import {
  DEFAULT_TASK_ROUTING_POLICY,
  EnvironmentId,
  InferenceServerId,
  type ClusterNodeTelemetry,
  type NodeCapacitySnapshot,
} from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  aggregateClusterSummary,
  buildClusterNodeTelemetry,
  routePromptCapacity,
} from "./ClusterCoordinator.ts";

const macEnv = EnvironmentId.make("env-mac-studio");
const linuxEnv = EnvironmentId.make("env-linux-gpu");
const offlineEnv = EnvironmentId.make("env-laptop");

const ollamaMac = InferenceServerId.make("ollama-mac");
const ollamaLinux = InferenceServerId.make("ollama-linux");

function makeNode(overrides: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status?: ClusterNodeTelemetry["status"];
  readonly isLocalHost?: boolean;
  readonly totalGb: number;
  readonly usedGb: number;
  readonly availableGb: number;
  readonly vramTotalGb?: number;
  readonly vramUsedGb?: number;
  readonly pressure?: "normal" | "warn" | "critical";
  readonly activeQueueDepth?: number;
  readonly loadedModels?: ClusterNodeTelemetry["loadedModels"];
  readonly availableModels?: ClusterNodeTelemetry["availableModels"];
}): ClusterNodeTelemetry {
  const capacity: NodeCapacitySnapshot = {
    telemetry: {
      capturedAt: "2026-12-31T00:00:00.000Z",
      engine: "Ollama",
      isLocal: true,
      memory: {
        totalGb: overrides.totalGb,
        usedGb: overrides.usedGb,
        availableGb: overrides.availableGb,
        unifiedMemory: overrides.vramTotalGb === undefined,
        ...(overrides.vramTotalGb !== undefined ? { vramTotalGb: overrides.vramTotalGb } : {}),
        ...(overrides.vramUsedGb !== undefined ? { vramUsedGb: overrides.vramUsedGb } : {}),
        ...(overrides.pressure !== undefined ? { pressure: overrides.pressure } : {}),
      },
      loadedModels: overrides.loadedModels ?? [],
      availableModels: overrides.availableModels ?? [],
      activeModel: null,
      tokensPerSecond: 60,
      policy: DEFAULT_TASK_ROUTING_POLICY,
      latestReceipt: null,
    },
    activeQueueDepth: overrides.activeQueueDepth ?? 0,
    queuedRequests: 0,
    activeModelResidency: overrides.loadedModels ?? [],
  };
  return buildClusterNodeTelemetry({
    environmentId: overrides.environmentId,
    label: overrides.label,
    status: overrides.status ?? "online",
    lastSeenAt: "2026-12-31T00:00:00.000Z",
    isLocalHost: overrides.isLocalHost ?? false,
    capacity: overrides.status === "offline" ? null : capacity,
  });
}

describe("ClusterCoordinator", () => {
  it("aggregates pooled usable, used, and available memory across online nodes only", () => {
    const mac = makeNode({
      environmentId: macEnv,
      label: "Mac Studio",
      isLocalHost: true,
      totalGb: 128,
      usedGb: 40,
      availableGb: 88,
    });
    const linux = makeNode({
      environmentId: linuxEnv,
      label: "Linux RTX",
      totalGb: 64,
      usedGb: 20,
      availableGb: 44,
      vramTotalGb: 24,
      vramUsedGb: 8,
    });
    const offline = makeNode({
      environmentId: offlineEnv,
      label: "Travel MacBook",
      status: "offline",
      totalGb: 32,
      usedGb: 10,
      availableGb: 22,
    });

    const summary = aggregateClusterSummary([mac, linux, offline], "2026-12-31T00:00:00.000Z");
    expect(summary.onlineCount).toBe(2);
    expect(summary.offlineCount).toBe(1);
    // Mac (128 unified) + Linux (24 discrete VRAM) = 152 GB usable
    expect(summary.totalUsableMemoryGb).toBe(152);
    expect(summary.usedMemoryGb).toBe(48);
    expect(summary.totalAvailableMemoryGb).toBe(104);
  });

  it("routes prompt capacity to the node with room, loaded residency bonus, and lower queue depth", () => {
    const GIB = 1024 ** 3;
    const macBusy = makeNode({
      environmentId: macEnv,
      label: "Mac Studio",
      isLocalHost: true,
      totalGb: 64,
      usedGb: 52,
      availableGb: 12,
      activeQueueDepth: 2,
      availableModels: [
        {
          serverId: ollamaMac,
          serverName: "Ollama Mac",
          baseUrl: "http://127.0.0.1:11434/v1",
          modelId: "qwen3-coder:30b",
          sizeBytes: 18 * GIB,
        },
      ],
    });
    const linuxReady = makeNode({
      environmentId: linuxEnv,
      label: "Linux Studio",
      totalGb: 128,
      usedGb: 24,
      availableGb: 104,
      activeQueueDepth: 0,
      loadedModels: [
        {
          serverId: ollamaLinux,
          modelId: "qwen3-coder:30b",
          sizeBytes: 18 * GIB,
        },
      ],
      availableModels: [
        {
          serverId: ollamaLinux,
          serverName: "Ollama Linux",
          baseUrl: "http://100.64.0.5:11434/v1",
          modelId: "qwen3-coder:30b",
          sizeBytes: 18 * GIB,
        },
      ],
    });

    const decision = routePromptCapacity([macBusy, linuxReady], {
      prompt: "Refactor the compiler pass",
      preferredModelId: "qwen3-coder:30b",
    });

    expect(decision.fits).toBe(true);
    expect(decision.selectedEnvironmentId).toBe(linuxEnv);
    expect(decision.selectedServerId).toBe(ollamaLinux);
    expect(decision.selectedModelId).toBe("qwen3-coder:30b");
    expect(decision.reason).toContain("already resident");
  });

  it("returns fits=false cleanly and surfaces smaller fitting alternatives when preferredModelId lacks headroom", () => {
    const GIB = 1024 ** 3;
    const smallMac = makeNode({
      environmentId: macEnv,
      label: "MacBook Air",
      isLocalHost: true,
      totalGb: 16,
      usedGb: 10,
      availableGb: 6,
      availableModels: [
        {
          serverId: ollamaMac,
          serverName: "Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          modelId: "qwen3.5:122b",
          sizeBytes: 70 * GIB,
        },
        {
          serverId: ollamaMac,
          serverName: "Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          modelId: "qwen3:1.7b",
          sizeBytes: 1.4 * GIB,
        },
      ],
    });

    const decision = routePromptCapacity([smallMac], {
      prompt: "Analyze architecture",
      preferredModelId: "qwen3.5:122b",
    });
    expect(decision.fits).toBe(false);
    expect(decision.selectedEnvironmentId).toBeNull();
    expect(decision.reason).toContain("Insufficient headroom");
    expect(decision.alternatives[0]?.modelId).toBe("qwen3:1.7b");
    expect(decision.alternatives[0]?.verdict).toBe("allow");
  });
});
