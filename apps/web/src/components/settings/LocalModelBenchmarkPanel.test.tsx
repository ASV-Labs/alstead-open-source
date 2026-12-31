// @vitest-environment jsdom
import {
  DEFAULT_TASK_ROUTING_POLICY,
  EnvironmentId,
  InferenceServerId,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type BenchmarkRunState,
  type TaskRoutingPolicyPatch,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  LocalModelBenchmarkPanel,
  formatBenchmarkSize,
  formatBenchmarkSpeed,
  formatBenchmarkTtft,
  hasRecommendedLanes,
  type LocalModelBenchmarkRpcClient,
} from "./LocalModelBenchmarkPanel";

const GIB = 1024 ** 3;
const envId = EnvironmentId.make("env-benchmark-test");
const ollamaId = InferenceServerId.make("ollama");
const remoteId = InferenceServerId.make("remote");

const sampleBenchmarkResult: BenchmarkLocalModelsResult = {
  startedAt: "2026-12-12T02:00:00.000Z",
  completedAt: "2026-12-12T02:00:04.500Z",
  totalDurationMs: 4_500,
  costUsd: 0,
  entries: [
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      modelId: "qwen3:4b",
      engine: "Ollama",
      sizeBytes: Math.round(2.6 * GIB),
      status: "ok",
      ttftMs: 112.4,
      tokensPerSecond: 118.6,
      totalMs: 620,
      outputTokens: 48,
      recommendedLane: "quick",
      unloadedAfterRun: true,
    },
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      modelId: "qwen3-coder:30b",
      engine: "Ollama",
      sizeBytes: Math.round(18.5 * GIB),
      status: "ok",
      ttftMs: 310.2,
      tokensPerSecond: 54.3,
      totalMs: 1_240,
      outputTokens: 48,
      recommendedLane: "code",
      unloadedAfterRun: true,
    },
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      modelId: "deepseek-r1:70b",
      engine: "Ollama",
      sizeBytes: Math.round(42 * GIB),
      status: "ok",
      ttftMs: 890,
      tokensPerSecond: 19.4,
      totalMs: 2_310,
      outputTokens: 42,
      recommendedLane: "deep",
      unloadedAfterRun: true,
    },
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      modelId: "gemma4:26b",
      engine: "Ollama",
      sizeBytes: Math.round(16 * GIB),
      status: "ok",
      ttftMs: 405,
      tokensPerSecond: 43.2,
      totalMs: 1_450,
      outputTokens: 46,
      recommendedLane: "vision",
      unloadedAfterRun: true,
    },
    {
      serverId: remoteId,
      serverName: "Remote Cloud",
      modelId: "gpt-4o",
      status: "skipped",
      ttftMs: null,
      tokensPerSecond: null,
      totalMs: 0,
      outputTokens: 0,
      recommendedLane: null,
      unloadedAfterRun: false,
      error: "Skipped: non-loopback endpoint.",
    },
  ],
  recommendedLaneModels: {
    quick: { serverId: ollamaId, modelId: "qwen3:4b" },
    code: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
    deep: { serverId: ollamaId, modelId: "deepseek-r1:70b" },
    vision: { serverId: ollamaId, modelId: "gemma4:26b" },
  },
};

describe("LocalModelBenchmarkPanel pure helpers", () => {
  it("formats sizes, TTFT, speeds, and detects recommended lanes", () => {
    expect(formatBenchmarkSize(undefined)).toBe("—");
    expect(formatBenchmarkSize(0)).toBe("—");
    expect(formatBenchmarkSize(Math.round(2.5 * GIB))).toBe("2.50 GB");
    expect(formatBenchmarkSize(Math.round(18.5 * GIB))).toBe("18.5 GB");

    expect(formatBenchmarkTtft(null)).toBe("—");
    expect(formatBenchmarkTtft(245.6)).toBe("246 ms");

    expect(formatBenchmarkSpeed(null)).toBe("—");
    expect(formatBenchmarkSpeed(62.44)).toBe("62.4 tok/s");

    expect(hasRecommendedLanes(undefined)).toBe(false);
    expect(hasRecommendedLanes({})).toBe(false);
    expect(hasRecommendedLanes({ quick: { serverId: ollamaId, modelId: "qwen3:4b" } })).toBe(true);
  });
});

describe("LocalModelBenchmarkPanel UI", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderPanel(props: {
    canOperate?: boolean;
    rpcClient?: LocalModelBenchmarkRpcClient;
    initialResult?: BenchmarkLocalModelsResult | null;
    initialHistory?: ReadonlyArray<BenchmarkRunState>;
  }) {
    return act(async () => {
      root.render(
        <RegistryProvider>
          <LocalModelBenchmarkPanel
            environmentId={envId}
            canOperate={props.canOperate ?? true}
            computerId="mac-studio-test"
            computerLabel="Mac Studio Test"
            {...(props.rpcClient !== undefined ? { rpcClient: props.rpcClient } : {})}
            {...(props.initialResult !== undefined ? { initialResult: props.initialResult } : {})}
            {...(props.initialHistory !== undefined
              ? { initialHistory: props.initialHistory }
              : {})}
          />
        </RegistryProvider>,
      );
    });
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(label),
    );
  }

  it("renders safety badge, runs benchmark with spinner state, renders table rows, and applies optimal JEV lanes", async () => {
    let resolveBenchmark!: (value: BenchmarkLocalModelsResult) => void;
    const benchmarkModels = vi.fn(
      (_input: BenchmarkLocalModelsInput) =>
        new Promise<BenchmarkLocalModelsResult>((resolve) => {
          resolveBenchmark = resolve;
        }),
    );
    const updateRoutingPolicy = vi.fn(async (patch: TaskRoutingPolicyPatch) => ({
      policy: {
        ...DEFAULT_TASK_ROUTING_POLICY,
        enabled: patch.enabled ?? true,
        mode: patch.mode ?? "auto-jev",
        laneModels: sampleBenchmarkResult.recommendedLaneModels,
      },
    }));

    await renderPanel({ rpcClient: { benchmarkModels, updateRoutingPolicy } });

    // Safety badge present
    const safetyBadge = container.querySelector('[data-slot="benchmark-safety-badge"]');
    expect(safetyBadge?.textContent).toContain(
      "$0 Local · Sequential 1-at-a-time · Auto-Unloads RAM",
    );

    const runButton = findButton("Run $0 Local Benchmark");
    expect(runButton).toBeDefined();
    expect(runButton?.disabled).toBe(false);

    // Click run -> enters spinner / disabled state
    await act(async () => {
      runButton!.click();
    });
    expect(benchmarkModels).toHaveBeenCalledWith({ maxModels: 6, autoApplyLanes: false });
    expect(container.querySelector('[data-slot="benchmark-spinner"]')).not.toBeNull();
    const busyButton = findButton("Benchmarking");
    expect(busyButton?.disabled).toBe(true);

    // Resolve benchmark
    await act(async () => {
      resolveBenchmark(sampleBenchmarkResult);
    });

    // Results table columns and rows rendered
    const headers = Array.from(container.querySelectorAll("thead th")).map((th) =>
      th.textContent?.trim(),
    );
    expect(headers).toEqual([
      "Model",
      "Size",
      "TTFT (ms)",
      "Speed (tok/s)",
      "Recommended Lane",
      "Status",
    ]);

    const rows = Array.from(container.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(5);
    expect(container.textContent).toContain("qwen3:4b");
    expect(container.textContent).toContain("112 ms");
    expect(container.textContent).toContain("118.6 tok/s");
    expect(container.textContent).toContain("Quick");
    expect(container.textContent).toContain("Code");
    expect(container.textContent).toContain("Deep");
    expect(container.textContent).toContain("Vision");
    expect(container.textContent).toContain("Unloaded");
    expect(container.textContent).toContain("Skipped");
    expect(container.textContent).toContain("$0.00");

    // 1-click Apply Optimal JEV Lanes
    const applyButton = findButton("Apply Optimal JEV Lanes");
    expect(applyButton).toBeDefined();
    expect(applyButton?.disabled).toBe(false);

    await act(async () => {
      applyButton!.click();
    });

    expect(updateRoutingPolicy).toHaveBeenCalledWith({
      enabled: true,
      mode: "auto-jev",
      laneModels: sampleBenchmarkResult.recommendedLaneModels,
    });
    const confirmation = container.querySelector('[data-slot="benchmark-applied-confirmation"]');
    expect(confirmation?.textContent).toContain(
      "Optimal JEV lanes applied (Auto-JEV routing active).",
    );
  });

  it("disables controls when user lacks operate permission", async () => {
    const benchmarkModels = vi.fn(async () => sampleBenchmarkResult);
    const updateRoutingPolicy = vi.fn(async () => ({ policy: DEFAULT_TASK_ROUTING_POLICY }));

    await renderPanel({
      canOperate: false,
      rpcClient: { benchmarkModels, updateRoutingPolicy },
      initialResult: sampleBenchmarkResult,
    });

    expect(findButton("Run $0 Local Benchmark")?.disabled).toBe(true);
    expect(findButton("Apply Optimal JEV Lanes")?.disabled).toBe(true);
  });

  it("shows alert on benchmark failure and disables Apply when no lanes were recommended", async () => {
    const benchmarkModels = vi.fn(async () => {
      throw new Error("Local Ollama is unreachable.");
    });
    const updateRoutingPolicy = vi.fn(async () => ({ policy: DEFAULT_TASK_ROUTING_POLICY }));

    await renderPanel({
      rpcClient: { benchmarkModels, updateRoutingPolicy },
      initialResult: {
        startedAt: "2026-12-12T02:00:00.000Z",
        completedAt: "2026-12-12T02:00:00.100Z",
        totalDurationMs: 100,
        costUsd: 0,
        entries: [
          {
            serverId: ollamaId,
            serverName: "Local Ollama",
            modelId: "broken:7b",
            status: "error",
            ttftMs: null,
            tokensPerSecond: null,
            totalMs: 90,
            outputTokens: 0,
            recommendedLane: null,
            unloadedAfterRun: true,
            error: "Local server returned HTTP 500.",
          },
        ],
        recommendedLaneModels: {},
      },
    });

    expect(findButton("Apply Optimal JEV Lanes")?.disabled).toBe(true);
    expect(container.textContent).toContain("Error");
    expect(container.textContent).toContain("Local server returned HTTP 500.");

    await act(async () => {
      findButton("Run $0 Local Benchmark")!.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Local Ollama is unreachable.");
  });

  it("renders all assigned lane badges when one model wins multiple lanes", async () => {
    const benchmarkModels = vi.fn(async () => sampleBenchmarkResult);
    const updateRoutingPolicy = vi.fn(async () => ({ policy: DEFAULT_TASK_ROUTING_POLICY }));

    await renderPanel({
      rpcClient: { benchmarkModels, updateRoutingPolicy },
      initialResult: {
        startedAt: "2026-12-12T02:00:00.000Z",
        completedAt: "2026-12-12T02:00:01.000Z",
        totalDurationMs: 1_000,
        costUsd: 0,
        entries: [
          {
            serverId: ollamaId,
            serverName: "Local Ollama",
            engine: "Ollama",
            modelId: "qwen3-coder:30b",
            sizeBytes: Math.round(17.3 * GIB),
            status: "ok",
            ttftMs: 1_200,
            tokensPerSecond: 145.0,
            totalMs: 1_500,
            outputTokens: 48,
            recommendedLane: "code",
            unloadedAfterRun: true,
          },
        ],
        recommendedLaneModels: {
          quick: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
          code: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
          deep: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
        },
      },
    });

    const row = container.querySelector("tbody tr");
    expect(row?.textContent).toContain("Quick");
    expect(row?.textContent).toContain("Code");
    expect(row?.textContent).toContain("Deep");
  });

  it("renders 6 real-work categories, category score matrix, per-computer history, and Stop & keep completed / Resume controls", async () => {
    const runningRun: BenchmarkRunState = {
      runId: "bench-run-1",
      computerId: "mac-studio-test",
      computerLabel: "Mac Studio Test",
      status: "running",
      startedAt: "2026-12-30T10:00:00.000Z",
      updatedAt: "2026-12-30T10:00:10.000Z",
      completedAt: null,
      categories: ["speed", "coding", "tools", "long_doc", "everyday", "vision"],
      totalModels: 2,
      completedModels: 1,
      entries: [
        {
          serverId: ollamaId,
          serverName: "Local Ollama",
          modelId: "qwen4:35b-a3b",
          quantization: "Q4_K_M",
          sizeBytes: 23 * GIB,
          status: "ok",
          ttftMs: 180,
          tokensPerSecond: 78.4,
          totalMs: 1_200,
          outputTokens: 64,
          recommendedLane: "code",
          unloadedAfterRun: true,
          overallScore: 94,
          categoryResults: [
            {
              category: "speed",
              status: "ok",
              score: 90,
              durationMs: 300,
              tokensPerSecond: 78.4,
              ttftMs: 180,
              detail: "fast",
            },
            {
              category: "coding",
              status: "ok",
              score: 100,
              durationMs: 500,
              tokensPerSecond: 75,
              ttftMs: null,
              detail: "4/4 tests passed",
            },
            {
              category: "vision",
              status: "skipped",
              score: null,
              durationMs: 0,
              tokensPerSecond: null,
              ttftMs: null,
              detail: "No vision",
            },
          ],
        },
      ],
      recommendedLaneModels: { code: { serverId: ollamaId, modelId: "qwen4:35b-a3b" } },
    };

    const stoppedRun: BenchmarkRunState = { ...runningRun, status: "stopped" };
    const resumedRun: BenchmarkRunState = {
      ...runningRun,
      status: "completed",
      completedModels: 2,
      completedAt: "2026-12-30T10:02:00.000Z",
    };

    const startBenchmarkRun = vi.fn(async () => runningRun);
    const stopBenchmarkRun = vi.fn(async () => stoppedRun);
    const resumeBenchmarkRun = vi.fn(async () => resumedRun);
    const listBenchmarkHistory = vi.fn(async () => ({ runs: [runningRun] }));

    await renderPanel({
      rpcClient: {
        benchmarkModels: vi.fn(async () => sampleBenchmarkResult),
        updateRoutingPolicy: vi.fn(async () => ({ policy: DEFAULT_TASK_ROUTING_POLICY })),
        startBenchmarkRun,
        stopBenchmarkRun,
        resumeBenchmarkRun,
        listBenchmarkHistory,
      },
      initialHistory: [runningRun],
    });

    // Category matrix and 6 categories rendered
    expect(container.textContent).toContain("Using tools");
    expect(container.textContent).toContain("Long docs");
    expect(container.textContent).toContain("Q4_K_M");
    expect(container.textContent).toContain("94/100");
    expect(container.querySelector('[data-slot="benchmark-category-matrix"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="benchmark-history-list"]')).not.toBeNull();

    // Click Stop & keep completed
    const stopBtn = findButton("Stop & keep completed");
    expect(stopBtn).toBeDefined();
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBenchmarkRun).toHaveBeenCalledWith({ runId: "bench-run-1" });
    expect(container.textContent).toContain("Stopped");

    // Click Resume
    const resumeBtn = findButton("Resume");
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(resumeBenchmarkRun).toHaveBeenCalledWith({ runId: "bench-run-1" });
    expect(container.textContent).toContain("Completed");
  });
});
