import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  type LocalComputeTelemetrySnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveComposerEffortBridge, resolveJevStatusPillCopy } from "./localComputePresentation";

describe("resolveJevStatusPillCopy", () => {
  const baseSnapshot: LocalComputeTelemetrySnapshot = {
    capturedAt: "2026-12-12T10:00:00.000Z",
    engine: "ollama",
    isLocal: true,
    memory: { totalGb: 128, usedGb: 40, availableGb: 88, unifiedMemory: true },
    loadedModels: [],
    availableModels: [],
    activeModel: {
      serverId: InferenceServerId.make("ollama"),
      modelId: "qwen3:8b",
      endpoint: "http://127.0.0.1:11434/v1",
    },
    tokensPerSecond: 48.2,
    policy: DEFAULT_TASK_ROUTING_POLICY,
    latestReceipt: null,
  };

  it("shows Auto (JEV) and speed when auto-jev is enabled before first receipt", () => {
    expect(resolveJevStatusPillCopy(baseSnapshot)).toEqual({
      label: "Auto (JEV)",
      stakesActive: false,
      speedSuffix: "48 tok/s",
    });
  });

  it("flags Stakes Guard active and shows decided lane when receipt triggered stakes guard", () => {
    expect(
      resolveJevStatusPillCopy({
        ...baseSnapshot,
        latestReceipt: {
          receiptId: "r1",
          timestamp: "2026-12-12T10:01:00.000Z",
          requestedMode: "auto-jev",
          decidedLane: "deep",
          tier: "frontier",
          selectedModel: "llama3.3:70b",
          selectedEndpoint: "http://127.0.0.1:11434/v1",
          isLocal: true,
          reason: "Stakes guard triggered",
          confidence: 0.96,
          stakesTriggered: true,
          stakesCategories: ["financial", "security"],
          scorerMode: "heuristic",
          latencyMs: 1.5,
        },
      }),
    ).toEqual({
      label: "Auto · Deep",
      stakesActive: true,
      speedSuffix: "48 tok/s",
    });
  });

  it("shows active model name in manual compute mode", () => {
    expect(
      resolveJevStatusPillCopy({
        ...baseSnapshot,
        policy: { ...DEFAULT_TASK_ROUTING_POLICY, mode: "manual" },
      }),
    ).toEqual({
      label: "qwen3:8b",
      stakesActive: false,
      speedSuffix: "48 tok/s",
    });
  });
});

describe("resolveComposerEffortBridge", () => {
  it("extracts active preset and descriptor metadata for reasoning models", () => {
    const bridge = resolveComposerEffortBridge({
      descriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
      options: [{ id: "reasoningEffort", value: "high" }],
    });

    expect(bridge).toEqual({
      descriptorId: "reasoningEffort",
      availableEfforts: ["low", "medium", "high"],
      activePreset: "DEEP",
      supported: true,
    });
  });

  it("returns unsupported cleanly when model exposes no reasoning effort option", () => {
    expect(
      resolveComposerEffortBridge({
        descriptors: [{ id: "fastMode", label: "Fast mode", type: "boolean" }],
        options: undefined,
      }),
    ).toEqual({
      descriptorId: null,
      availableEfforts: [],
      activePreset: null,
      supported: false,
    });
  });
});
