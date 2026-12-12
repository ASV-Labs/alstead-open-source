import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  type AvailableLocalModel,
  type LocalComputeTelemetrySnapshot,
  type RoutingReceipt,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveEffectiveLocalComputeSnapshot } from "./localComputePresentation";

const SERVER_ID = InferenceServerId.make("ollama-mac");

const AVAILABLE: AvailableLocalModel[] = [
  {
    serverId: SERVER_ID,
    serverName: "Mac Studio M4",
    baseUrl: "http://127.0.0.1:11434/v1",
    engine: "ollama",
    modelId: "qwen3:8b",
    sizeBytes: 5 * 1024 ** 3,
  },
];

describe("resolveEffectiveLocalComputeSnapshot", () => {
  it("synthesizes a valid offline snapshot from hardware + available models when live snapshot is null", () => {
    const snapshot = resolveEffectiveLocalComputeSnapshot({
      liveSnapshot: null,
      policy: DEFAULT_TASK_ROUTING_POLICY,
      activeModel: null,
      latestReceipt: null,
      availableModels: AVAILABLE,
      hardwareTotalBytes: 128 * 1024 ** 3,
      hardwareChip: "Apple M4 Max",
      hardwareUnifiedMemory: true,
    });

    expect(snapshot.isLocal).toBe(true);
    expect(snapshot.memory.totalGb).toBe(128);
    expect(snapshot.memory.chip).toBe("Apple M4 Max");
    expect(snapshot.activeModel?.modelId).toBe("qwen3:8b");
  });

  it("prefers newer preview receipt while preserving live memory & loadedModels telemetry", () => {
    const liveReceipt: RoutingReceipt = {
      receiptId: "r-live",
      timestamp: "2026-12-12T09:00:00.000Z",
      requestedMode: "auto-jev",
      decidedLane: "quick",
      tier: "fast",
      selectedModel: "qwen3:8b",
      selectedEndpoint: "http://127.0.0.1:11434/v1",
      selectedServerId: SERVER_ID,
      isLocal: true,
      reason: "Quick Q&A",
      confidence: 0.9,
      stakesTriggered: false,
      stakesCategories: [],
      scorerMode: "heuristic",
      latencyMs: 1.2,
    };
    const previewReceipt: RoutingReceipt = {
      ...liveReceipt,
      receiptId: "r-preview",
      decidedLane: "deep",
      tier: "frontier",
      stakesTriggered: true,
      stakesCategories: ["security", "irreversible"],
      reason: "Stakes guard enforced deep lane",
    };

    const liveSnapshot: LocalComputeTelemetrySnapshot = {
      capturedAt: "2026-12-12T09:05:00.000Z",
      engine: "ollama",
      isLocal: true,
      memory: {
        totalGb: 128,
        usedGb: 42,
        availableGb: 86,
        unifiedMemory: true,
        pressure: "normal",
      },
      loadedModels: [{ serverId: SERVER_ID, modelId: "qwen3:8b", sizeVramBytes: 5 * 1024 ** 3 }],
      availableModels: AVAILABLE,
      activeModel: {
        serverId: SERVER_ID,
        modelId: "qwen3:8b",
        endpoint: "http://127.0.0.1:11434/v1",
        lane: "quick",
      },
      tokensPerSecond: 64.5,
      policy: DEFAULT_TASK_ROUTING_POLICY,
      latestReceipt: liveReceipt,
    };

    const effective = resolveEffectiveLocalComputeSnapshot({
      liveSnapshot,
      policy: DEFAULT_TASK_ROUTING_POLICY,
      activeModel: liveSnapshot.activeModel,
      latestReceipt: previewReceipt,
      availableModels: AVAILABLE,
    });

    expect(effective.latestReceipt?.receiptId).toBe("r-preview");
    expect(effective.latestReceipt?.stakesCategories).toEqual(["security", "irreversible"]);
    expect(effective.loadedModels).toHaveLength(1);
    expect(effective.tokensPerSecond).toBe(64.5);
  });
});
