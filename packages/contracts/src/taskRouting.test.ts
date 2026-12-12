import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  BenchmarkLocalModelsInput,
  BenchmarkLocalModelsResult,
  clientRpcRequiredScopes,
  DEFAULT_TASK_ROUTING_POLICY,
  INTEL_MAC_COMPUTE_ADVISORY,
  InferenceServerId,
  LocalComputeTelemetrySnapshot,
  LocalModelBenchmarkEntry,
  RoutingReceipt,
  TASK_LANES,
  TASK_ROUTING_WS_METHODS,
  TaskLane,
  TaskRoutingPolicy,
  UnifiedMemoryTelemetry,
  WsClientRpcGroup,
  WsRpcGroup,
  WsWorkshopRpcGroup,
} from "./index.ts";

describe("taskRouting contracts", () => {
  it("accepts all four task lanes and rejects unknown lanes", () => {
    const decode = Schema.decodeUnknownSync(TaskLane);
    for (const lane of TASK_LANES) {
      expect(decode(lane)).toBe(lane);
    }
    expect(() => decode("turbo")).toThrow();
  });

  it("round-trips TaskRoutingPolicy including lane assignments and confidence bounds", () => {
    const decode = Schema.decodeUnknownSync(TaskRoutingPolicy);
    expect(decode(DEFAULT_TASK_ROUTING_POLICY)).toEqual(DEFAULT_TASK_ROUTING_POLICY);

    const custom = decode({
      enabled: true,
      mode: "auto-jev",
      useLocalLogprobScorer: true,
      stakesGuardEnabled: true,
      laneModels: {
        quick: { serverId: InferenceServerId.make("ollama"), modelId: "qwen3:8b" },
        code: { serverId: InferenceServerId.make("ollama"), modelId: "qwen3-coder:30b" },
        deep: { serverId: InferenceServerId.make("ollama"), modelId: "deepseek-r1:70b" },
        vision: { serverId: InferenceServerId.make("ollama"), modelId: "gemma4:26b" },
      },
      frontierFallbackModel: { provider: "anthropic", modelId: "claude-opus-4-6" },
      confidenceBumpThreshold: 0.55,
    });
    expect(custom.laneModels.code?.modelId).toBe("qwen3-coder:30b");
    expect(custom.frontierFallbackModel?.provider).toBe("anthropic");

    expect(() =>
      decode({
        ...DEFAULT_TASK_ROUTING_POLICY,
        confidenceBumpThreshold: 1.5,
      }),
    ).toThrow();
  });

  it("validates immutable RoutingReceipt fields and stakes categories", () => {
    const decode = Schema.decodeUnknownSync(RoutingReceipt);
    const receipt = decode({
      receiptId: "rcpt_001",
      timestamp: "2026-12-11T15:15:40.000Z",
      requestedMode: "auto-jev",
      decidedLane: "deep",
      tier: "frontier",
      selectedModel: "qwen3-coder:30b",
      selectedEndpoint: "http://127.0.0.1:11434/v1",
      selectedServerId: "ollama",
      isLocal: true,
      reason: "Stakes guard triggered (medical); escalated to deep lane.",
      confidence: 0.91,
      stakesTriggered: true,
      stakesCategories: ["medical"],
      scorerMode: "heuristic",
      latencyMs: 0.4,
      tokensPerSecond: 64.2,
      unifiedRamGb: 42.5,
    });
    expect(receipt.decidedLane).toBe("deep");
    expect(receipt.stakesTriggered).toBe(true);
    expect(receipt.stakesCategories).toEqual(["medical"]);

    expect(() =>
      decode({
        ...receipt,
        stakesCategories: ["unknown_domain"],
      }),
    ).toThrow();
  });

  it("validates LocalComputeTelemetrySnapshot and exposes WS method constants", () => {
    const decode = Schema.decodeUnknownSync(LocalComputeTelemetrySnapshot);
    const snapshot = decode({
      capturedAt: "2026-12-11T15:15:40.000Z",
      engine: "Apple Silicon · Ollama",
      isLocal: true,
      memory: {
        totalGb: 128,
        usedGb: 48.2,
        availableGb: 79.8,
        unifiedMemory: true,
        chip: "Apple M3 Max",
        pressure: "normal",
      },
      loadedModels: [
        {
          serverId: "ollama",
          modelId: "qwen3-coder:30b",
          sizeBytes: 18_500_000_000,
          sizeVramBytes: 18_500_000_000,
          engine: "Ollama",
        },
      ],
      availableModels: [
        {
          serverId: "ollama",
          serverName: "Local Ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          engine: "Ollama",
          modelId: "qwen3-coder:30b",
          sizeBytes: 18_500_000_000,
          quantization: "Q4_K_M",
          vision: false,
        },
      ],
      activeModel: {
        serverId: "ollama",
        modelId: "qwen3-coder:30b",
        endpoint: "http://127.0.0.1:11434/v1",
        engine: "Ollama",
        lane: "code",
      },
      tokensPerSecond: 58.4,
      policy: DEFAULT_TASK_ROUTING_POLICY,
      latestReceipt: null,
    });
    expect(snapshot.memory.totalGb).toBe(128);
    expect(snapshot.loadedModels).toHaveLength(1);
    expect(TASK_ROUTING_WS_METHODS.localComputeUnloadModel).toBe("localCompute.unloadModel");
  });

  it("validates cross-platform UnifiedMemoryTelemetry classes (Apple Silicon, NVIDIA CUDA, Intel Mac)", () => {
    const decodeMemory = Schema.decodeUnknownSync(UnifiedMemoryTelemetry);

    const appleSilicon = decodeMemory({
      totalGb: 128,
      usedGb: 42.1,
      availableGb: 85.9,
      unifiedMemory: true,
      chip: "Apple M3 Max",
      pressure: "normal",
      platformKind: "apple-silicon",
      acceleratorLabel: "Apple Silicon (Metal)",
      memoryLabel: "Unified RAM",
    });
    expect(appleSilicon.platformKind).toBe("apple-silicon");
    expect(appleSilicon.acceleratorLabel).toBe("Apple Silicon (Metal)");

    const nvidiaCuda = decodeMemory({
      totalGb: 32,
      usedGb: 14.5,
      availableGb: 17.5,
      unifiedMemory: false,
      pressure: "normal",
      platformKind: "nvidia-cuda",
      acceleratorLabel: "NVIDIA GeForce RTX 3080 Ti",
      memoryLabel: "VRAM",
      vramUsedGb: 6.0,
      vramTotalGb: 12.0,
      gpuUtilizationPercent: 42,
      gpus: [
        {
          name: "NVIDIA GeForce RTX 3080 Ti",
          vramUsedGb: 6.0,
          vramTotalGb: 12.0,
          vramAvailableGb: 6.0,
          utilizationPercent: 42,
        },
      ],
    });
    expect(nvidiaCuda.platformKind).toBe("nvidia-cuda");
    expect(nvidiaCuda.vramTotalGb).toBe(12.0);
    expect(nvidiaCuda.gpus).toHaveLength(1);

    const intelMac = decodeMemory({
      totalGb: 32,
      usedGb: 16,
      availableGb: 16,
      unifiedMemory: false,
      platformKind: "intel-mac",
      acceleratorLabel: "Intel Mac (CPU)",
      memoryLabel: "System RAM",
      advisory: INTEL_MAC_COMPUTE_ADVISORY,
    });
    expect(intelMac.platformKind).toBe("intel-mac");
    expect(intelMac.advisory).toBe(INTEL_MAC_COMPUTE_ADVISORY);

    expect(() =>
      decodeMemory({
        totalGb: 32,
        usedGb: 16,
        availableGb: 16,
        unifiedMemory: false,
        gpuUtilizationPercent: 105,
      }),
    ).toThrow();
  });

  it("binds WsTaskRoutingRpcGroup into WsClientRpcGroup with proper permission scopes", () => {
    const clientMethods = new Set(WsClientRpcGroup.requests.keys());
    for (const method of Object.values(TASK_ROUTING_WS_METHODS)) {
      expect(clientMethods.has(method)).toBe(true);
    }

    expect(clientRpcRequiredScopes(TASK_ROUTING_WS_METHODS.localComputeGetTelemetry, {})).toEqual([
      AuthOrchestrationReadScope,
    ]);
    for (const operateMethod of [
      TASK_ROUTING_WS_METHODS.localComputeSwitchModel,
      TASK_ROUTING_WS_METHODS.localComputeUnloadModel,
      TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy,
      TASK_ROUTING_WS_METHODS.localComputeRouteTask,
      TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels,
    ]) {
      expect(clientRpcRequiredScopes(operateMethod, {})).toEqual([AuthOrchestrationOperateScope]);
    }
  });

  it("validates localCompute.benchmarkModels schemas and wires into WsWorkshopRpcGroup", () => {
    expect(TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels).toBe(
      "localCompute.benchmarkModels",
    );
    expect(
      WsWorkshopRpcGroup.requests.has(TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels),
    ).toBe(true);
    expect(WsRpcGroup.requests.has(TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels)).toBe(true);

    const decodeInput = Schema.decodeUnknownSync(BenchmarkLocalModelsInput);
    expect(decodeInput({})).toEqual({});
    expect(
      decodeInput({
        serverId: InferenceServerId.make("ollama"),
        modelIds: ["qwen3:8b", "qwen3-coder:30b"],
        maxModels: 6,
        autoApplyLanes: true,
      }),
    ).toEqual({
      serverId: "ollama",
      modelIds: ["qwen3:8b", "qwen3-coder:30b"],
      maxModels: 6,
      autoApplyLanes: true,
    });
    expect(() => decodeInput({ maxModels: 0 })).toThrow();
    expect(() => decodeInput({ maxModels: 11 })).toThrow();
    expect(() => decodeInput({ maxModels: 2.5 })).toThrow();

    const decodeEntry = Schema.decodeUnknownSync(LocalModelBenchmarkEntry);
    const okEntry = decodeEntry({
      serverId: "ollama",
      serverName: "Local Ollama",
      modelId: "qwen3-coder:30b",
      engine: "Ollama",
      sizeBytes: 18_500_000_000,
      status: "ok",
      ttftMs: 245.5,
      tokensPerSecond: 62.4,
      totalMs: 1_015.2,
      outputTokens: 48,
      recommendedLane: "code",
      unloadedAfterRun: true,
    });
    expect(okEntry.recommendedLane).toBe("code");
    expect(okEntry.unloadedAfterRun).toBe(true);

    const skippedEntry = decodeEntry({
      serverId: "remote",
      serverName: "Remote Cloud",
      modelId: "gpt-4o",
      status: "skipped",
      ttftMs: null,
      tokensPerSecond: null,
      totalMs: 0,
      outputTokens: 0,
      recommendedLane: null,
      unloadedAfterRun: false,
      error: "Skipped: non-loopback server.",
    });
    expect(skippedEntry.status).toBe("skipped");

    expect(() => decodeEntry({ ...okEntry, status: "running" })).toThrow();

    const decodeResult = Schema.decodeUnknownSync(BenchmarkLocalModelsResult);
    const result = decodeResult({
      startedAt: "2026-12-12T02:00:00.000Z",
      completedAt: "2026-12-12T02:00:05.000Z",
      totalDurationMs: 5_000,
      costUsd: 0,
      entries: [okEntry, skippedEntry],
      recommendedLaneModels: {
        code: { serverId: "ollama", modelId: "qwen3-coder:30b" },
      },
      appliedPolicy: DEFAULT_TASK_ROUTING_POLICY,
    });
    expect(result.costUsd).toBe(0);
    expect(result.entries).toHaveLength(2);
    expect(result.appliedPolicy).toEqual(DEFAULT_TASK_ROUTING_POLICY);

    // Hard $0 invariant: non-zero costUsd must be rejected by schema
    expect(() => decodeResult({ ...result, costUsd: 0.01 })).toThrow();
  });
});
