// @vitest-environment jsdom
import {
  DEFAULT_TASK_ROUTING_POLICY,
  EnvironmentId,
  INTEL_MAC_COMPUTE_ADVISORY,
  InferenceServerId,
  type ClusterSummarySnapshot,
  type LocalComputeTelemetrySnapshot,
  type RoutingReceipt,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { createRoot } from "react-dom/client";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  LocalComputeBar,
  clearLocalComputeCacheForTests,
  previewJevRouteLocally,
  updateCachedLocalComputePolicy,
  type LocalComputeBarController,
  type LocalComputeRpcClient,
} from "./LocalComputeBar";
import { RoutingReceiptPill } from "./RoutingReceiptPill";
import { TaskModelSwitcherPopover } from "./TaskModelSwitcherPopover";

const ollamaId = InferenceServerId.make("ollama");

const sampleReceipt: RoutingReceipt = {
  receiptId: "jev_test_01",
  timestamp: "2026-12-11T15:15:40.000Z",
  requestedMode: "auto-jev",
  decidedLane: "code",
  tier: "balanced",
  selectedModel: "qwen3-coder:30b",
  selectedEndpoint: "http://127.0.0.1:11434/v1",
  selectedServerId: ollamaId,
  isLocal: true,
  reason: "Classified as balanced (code lane, 91% confidence) · Auto-matched local model.",
  confidence: 0.91,
  stakesTriggered: false,
  stakesCategories: [],
  scorerMode: "heuristic",
  latencyMs: 0.4,
  tokensPerSecond: 64.2,
  unifiedRamGb: 42.1,
};

const sampleSnapshot: LocalComputeTelemetrySnapshot = {
  capturedAt: "2026-12-11T15:15:40.000Z",
  engine: "Apple Silicon · Ollama",
  isLocal: true,
  memory: {
    totalGb: 128,
    usedGb: 42.1,
    availableGb: 85.9,
    unifiedMemory: true,
    chip: "Apple M3 Max",
    pressure: "normal",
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
      modelId: "qwen3:8b",
      sizeBytes: 5_200_000_000,
      quantization: "Q4_K_M",
      vision: false,
    },
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      engine: "Ollama",
      modelId: "qwen3-coder:30b",
      sizeBytes: 18_500_000_000,
      quantization: "Q4_K_M",
      vision: false,
    },
    {
      serverId: ollamaId,
      serverName: "Local Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      engine: "Ollama",
      modelId: "gemma4:26b",
      sizeBytes: 16_000_000_000,
      quantization: "Q4_K_M",
      vision: true,
    },
  ],
  activeModel: {
    serverId: ollamaId,
    modelId: "qwen3-coder:30b",
    endpoint: "http://127.0.0.1:11434/v1",
    engine: "Ollama",
    lane: "code",
  },
  tokensPerSecond: 64.2,
  policy: DEFAULT_TASK_ROUTING_POLICY,
  latestReceipt: sampleReceipt,
};

let renderer: ReactTestRenderer | null = null;

afterEach(async () => {
  if (renderer !== null) {
    const current = renderer;
    renderer = null;
    await act(async () => {
      current.unmount();
    });
  }
  clearLocalComputeCacheForTests();
});

function nodeText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (node && typeof node === "object" && "children" in node) {
    return nodeText((node as { children?: unknown }).children);
  }
  return "";
}

function textOf(instance: ReactTestRenderer): string {
  return nodeText(instance.toJSON()).replace(/\s+/g, " ").trim();
}

describe("LocalComputeBar, TaskModelSwitcherPopover & RoutingReceiptPill", () => {
  it("renders Apple Silicon telemetry, active model, task lane pill, Unified RAM, tok/s, and triggers 1-click Unload", async () => {
    const onUnloadModel = vi.fn();
    const controller: LocalComputeBarController = {
      snapshot: sampleSnapshot,
      onRefresh: vi.fn(),
      onSwitchModel: vi.fn(),
      onUnloadModel,
      onUpdatePolicy: vi.fn(),
      onPreviewRoute: vi.fn(),
    };

    await act(async () => {
      renderer = create(<LocalComputeBar controller={controller} />);
    });

    const renderedText = textOf(renderer!);
    expect(renderedText).toContain("Apple Silicon");
    expect(renderedText).toContain("qwen3-coder:30b");
    expect(renderedText).toContain("Auto · Code");
    expect(renderedText).toContain("42/128 GB");
    expect(renderedText).toContain("64 tok/s");
    expect(renderedText).toContain("Unload");

    const unloadBtn = renderer!.root.find(
      (node) => node.type === "button" && node.props["data-slot"] === "local-compute-unload-button",
    );
    const stopPropagation = vi.fn();
    await act(async () => {
      unloadBtn.props.onClick({ stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onUnloadModel).toHaveBeenCalledWith(ollamaId, "qwen3-coder:30b");
  });

  it("supports 1-click model switching, lane assignment, unload, and prompt routing preview in TaskModelSwitcherPopover", async () => {
    const onSwitchModel = vi.fn();
    const onUnloadModel = vi.fn();
    const onUpdatePolicy = vi.fn();
    const onPreviewRoute = vi.fn();

    await act(async () => {
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={sampleSnapshot}
          onRefresh={vi.fn()}
          onSwitchModel={onSwitchModel}
          onUnloadModel={onUnloadModel}
          onUpdatePolicy={onUpdatePolicy}
          onPreviewRoute={onPreviewRoute}
        />,
      );
    });

    // 1-click switch to qwen3:8b
    const qwenButton = renderer!.root
      .findAll((node) => node.type === "button")
      .find((node) =>
        node
          .findAll((child) => typeof child === "string" || typeof child.type === "string")
          .some((child) => child.children?.includes("qwen3:8b")),
      );
    expect(qwenButton).toBeDefined();
    await act(async () => {
      qwenButton!.props.onClick();
    });
    expect(onSwitchModel).toHaveBeenCalledWith(ollamaId, "qwen3:8b");

    // Assign Quick lane model via select
    const quickSelect = renderer!.root.find(
      (node) => node.type === "select" && node.props["aria-label"] === "Quick lane model",
    );
    await act(async () => {
      quickSelect.props.onChange({ target: { value: `${ollamaId}\u0000qwen3:8b` } });
    });
    expect(onUpdatePolicy).toHaveBeenCalledWith({
      laneModels: { quick: { serverId: ollamaId, modelId: "qwen3:8b" } },
    });

    // Submit preview route prompt
    const input = renderer!.root.find(
      (node) =>
        node.type === "input" && node.props["aria-label"] === "Test JEV task routing prompt",
    );
    await act(async () => {
      input.props.onChange({ target: { value: "drop table users" } });
    });
    const form = renderer!.root.find((node) => node.type === "form");
    await act(async () => {
      form.props.onSubmit({ preventDefault: vi.fn() });
    });
    expect(onPreviewRoute).toHaveBeenCalledWith("drop table users");
  });

  it("displays Stakes Guard warning badge and categories in RoutingReceiptPill", async () => {
    const highStakesReceipt: RoutingReceipt = {
      ...sampleReceipt,
      decidedLane: "deep",
      tier: "frontier",
      stakesTriggered: true,
      stakesCategories: ["medical", "irreversible"],
      reason: "Stakes guard triggered (medical, irreversible); enforced deep lane.",
    };

    await act(async () => {
      renderer = create(<RoutingReceiptPill receipt={highStakesReceipt} variant="expanded" />);
    });

    const renderedText = textOf(renderer!);
    expect(renderedText).toContain("Stakes Guard Active (High-Stakes Escalation)");
    expect(renderedText).toContain("medical, irreversible");
    expect(renderedText).toContain("tier:frontier");
  });

  it("previewJevRouteLocally routes quick, code, deep, and never under-routes high-stakes prompts", () => {
    const quick = previewJevRouteLocally(
      "Hey!",
      DEFAULT_TASK_ROUTING_POLICY,
      sampleSnapshot.availableModels,
      42.1,
      64.2,
    );
    expect(quick.decidedLane).toBe("quick");
    expect(quick.selectedModel).toBe("qwen3:8b");

    const code = previewJevRouteLocally(
      "Refactor this TypeScript diff",
      DEFAULT_TASK_ROUTING_POLICY,
      sampleSnapshot.availableModels,
      42.1,
      64.2,
    );
    expect(code.decidedLane).toBe("code");
    expect(code.selectedModel).toBe("qwen3-coder:30b");

    const stakes = previewJevRouteLocally(
      "drop table users",
      DEFAULT_TASK_ROUTING_POLICY,
      sampleSnapshot.availableModels,
      42.1,
      64.2,
    );
    expect(stakes.decidedLane).toBe("deep");
    expect(stakes.stakesTriggered).toBe(true);
    expect(stakes.stakesCategories).toContain("irreversible");
  });

  it("renders NVIDIA CUDA RTX 3080 Ti VRAM telemetry in both LocalComputeBar and TaskModelSwitcherPopover", async () => {
    const nvidiaSnapshot: LocalComputeTelemetrySnapshot = {
      ...sampleSnapshot,
      engine: "NVIDIA GeForce RTX 3080 Ti · Ollama",
      memory: {
        totalGb: 32,
        usedGb: 14.5,
        availableGb: 17.5,
        unifiedMemory: false,
        pressure: "normal",
        platformKind: "nvidia-cuda",
        acceleratorLabel: "NVIDIA GeForce RTX 3080 Ti",
        memoryLabel: "VRAM",
        vramUsedGb: 8.2,
        vramTotalGb: 12.0,
        gpuUtilizationPercent: 42,
        gpus: [
          {
            name: "NVIDIA GeForce RTX 3080 Ti",
            vramUsedGb: 8.2,
            vramTotalGb: 12.0,
            vramAvailableGb: 3.8,
            utilizationPercent: 42,
          },
        ],
      },
    };

    const controller: LocalComputeBarController = {
      snapshot: nvidiaSnapshot,
      onRefresh: vi.fn(),
      onSwitchModel: vi.fn(),
      onUnloadModel: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onPreviewRoute: vi.fn(),
    };

    await act(async () => {
      renderer = create(<LocalComputeBar controller={controller} />);
    });
    const barText = textOf(renderer!);
    expect(barText).toContain("NVIDIA GeForce RTX 3080 Ti");
    expect(barText).toContain("8.2 / 12.0 GB VRAM");

    await act(async () => {
      renderer!.unmount();
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={nvidiaSnapshot}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onUpdatePolicy={vi.fn()}
          onPreviewRoute={vi.fn()}
        />,
      );
    });
    const popoverText = textOf(renderer!);
    expect(popoverText).toContain("NVIDIA GeForce RTX 3080 Ti");
    expect(popoverText).toContain("8.2 / 12.0 GB VRAM");
    expect(popoverText).toContain("42% GPU");
    expect(popoverText).toContain("SYSTEM RAM");
  });

  it("renders Intel Mac (CPU) classification and cloud advisory banner", async () => {
    const intelSnapshot: LocalComputeTelemetrySnapshot = {
      ...sampleSnapshot,
      engine: "Intel Mac (CPU) · Cloud",
      isLocal: false,
      loadedModels: [],
      availableModels: [],
      activeModel: null,
      tokensPerSecond: null,
      memory: {
        totalGb: 32,
        usedGb: 16,
        availableGb: 16,
        unifiedMemory: false,
        pressure: "normal",
        platformKind: "intel-mac",
        acceleratorLabel: "Intel Mac (CPU)",
        memoryLabel: "System RAM",
        advisory: INTEL_MAC_COMPUTE_ADVISORY,
      },
    };

    await act(async () => {
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={intelSnapshot}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onUpdatePolicy={vi.fn()}
          onPreviewRoute={vi.fn()}
        />,
      );
    });
    const text = textOf(renderer!);
    expect(text).toContain("Intel Mac (CPU)");
    expect(text).toContain(INTEL_MAC_COMPUTE_ADVISORY);
  });

  it("wires live localCompute.* RPCs in ConnectedLocalComputeBar for telemetry fetch and 1-click unload", async () => {
    const envId = EnvironmentId.make("env-live-test");
    const getTelemetry = vi.fn<LocalComputeRpcClient["getTelemetry"]>(async () => sampleSnapshot);
    const unloadModel = vi.fn<LocalComputeRpcClient["unloadModel"]>(
      async ({ serverId, modelId }) => ({
        unloaded: true,
        serverId,
        modelId,
        message: "Unloaded model from Ollama via keep_alive=0.",
      }),
    );
    const rpcClient: LocalComputeRpcClient = {
      getTelemetry,
      switchModel: vi.fn(async () => null),
      unloadModel,
      updateRoutingPolicy: vi.fn(async () => null),
      routeTask: vi.fn(async () => null),
    };

    await act(async () => {
      renderer = create(
        <RegistryProvider>
          <LocalComputeBar environmentId={envId} rpcClient={rpcClient} />
        </RegistryProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getTelemetry).toHaveBeenCalledTimes(1);
    const renderedText = textOf(renderer!);
    expect(renderedText).toContain("Apple Silicon");
    expect(renderedText).toContain("qwen3-coder:30b");
    expect(renderedText).toContain("42/128 GB");

    const unloadBtn = renderer!.root.find(
      (node) => node.type === "button" && node.props["data-slot"] === "local-compute-unload-button",
    );
    await act(async () => {
      unloadBtn.props.onClick({ stopPropagation: vi.fn() });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unloadModel).toHaveBeenCalledWith({
      serverId: ollamaId,
      modelId: "qwen3-coder:30b",
    });
  });

  it("toggles Auto (JEV), Stakes Guard, and Local Logprob Scorer switches via onUpdatePolicy", async () => {
    const onUpdatePolicy = vi.fn();

    await act(async () => {
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={sampleSnapshot}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onUpdatePolicy={onUpdatePolicy}
          onPreviewRoute={vi.fn()}
        />,
      );
    });

    const autoSwitch = renderer!.root.find(
      (node) =>
        node.props["aria-label"] === "Auto-Switch by Task (JEV)" &&
        typeof node.props.onCheckedChange === "function",
    );
    const stakesSwitch = renderer!.root.find(
      (node) =>
        node.props["aria-label"] === "Stakes Guard (High-Stakes Tripwire)" &&
        typeof node.props.onCheckedChange === "function",
    );
    const logprobSwitch = renderer!.root.find(
      (node) =>
        node.props["aria-label"] === "Local Logprob Scorer" &&
        typeof node.props.onCheckedChange === "function",
    );

    await act(async () => {
      autoSwitch.props.onCheckedChange(false);
      stakesSwitch.props.onCheckedChange(false);
      logprobSwitch.props.onCheckedChange(true);
    });

    expect(onUpdatePolicy).toHaveBeenNthCalledWith(1, { enabled: false, mode: "manual" });
    expect(onUpdatePolicy).toHaveBeenNthCalledWith(2, { stakesGuardEnabled: false });
    expect(onUpdatePolicy).toHaveBeenNthCalledWith(3, { useLocalLogprobScorer: true });
  });

  it("omits redundant Cloud label when no local server or active model is configured", async () => {
    const cloudOnlySnapshot: LocalComputeTelemetrySnapshot = {
      ...sampleSnapshot,
      engine: "Apple Silicon · Cloud",
      isLocal: false,
      loadedModels: [],
      availableModels: [],
      activeModel: null,
      tokensPerSecond: null,
    };

    const controller: LocalComputeBarController = {
      snapshot: cloudOnlySnapshot,
      onRefresh: vi.fn(),
      onSwitchModel: vi.fn(),
      onUnloadModel: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onPreviewRoute: vi.fn(),
    };

    await act(async () => {
      renderer = create(<LocalComputeBar controller={controller} />);
    });

    const barText = textOf(renderer!);
    expect(barText.match(/\bCloud\b/g)?.length).toBe(1);
    expect(barText).toContain("42/128 GB");
  });

  it("exposes 1-click Auto-Tune ($0) shortcut in TaskModelSwitcherPopover when onOpenBenchmark is provided", async () => {
    const onOpenBenchmark = vi.fn();
    await act(async () => {
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={sampleSnapshot}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onUpdatePolicy={vi.fn()}
          onPreviewRoute={vi.fn()}
          onOpenBenchmark={onOpenBenchmark}
        />,
      );
    });

    const autoTuneBtn = renderer!.root.find(
      (node) =>
        node.type === "button" && node.props["data-slot"] === "task-switcher-auto-tune-button",
    );
    await act(async () => {
      autoTuneBtn.props.onClick();
    });

    expect(onOpenBenchmark).toHaveBeenCalledTimes(1);
  });

  it("preserves RAM telemetry, zero phantom loaded models, and lane policy across unmount/remount (Settings -> Back) while refreshing", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const envId = EnvironmentId.make("env-back-nav-test");
    const tunedPolicy = {
      ...DEFAULT_TASK_ROUTING_POLICY,
      laneModels: {
        quick: { serverId: ollamaId, modelId: "qwen3:8b" },
        code: { serverId: ollamaId, modelId: "qwen3-coder:30b" },
      },
    };
    const unloadedSnapshot: LocalComputeTelemetrySnapshot = {
      ...sampleSnapshot,
      loadedModels: [],
      policy: tunedPolicy,
    };

    const pendingResolvers: Array<(value: LocalComputeTelemetrySnapshot | null) => void> = [];
    const getTelemetry = vi
      .fn<LocalComputeRpcClient["getTelemetry"]>()
      .mockResolvedValueOnce(unloadedSnapshot)
      .mockImplementation(
        () =>
          new Promise<LocalComputeTelemetrySnapshot | null>((resolve) => {
            pendingResolvers.push(resolve);
          }),
      );

    const rpcClient: LocalComputeRpcClient = {
      getTelemetry,
      switchModel: vi.fn(async () => null),
      unloadModel: vi.fn(async () => null),
      updateRoutingPolicy: vi.fn(async () => null),
      routeTask: vi.fn(async () => null),
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    let root = createRoot(container);

    try {
      // 1. Mount initially and receive real telemetry (128 GB RAM, 0 loaded models, tuned lanes).
      await act(async () => {
        root.render(
          <RegistryProvider>
            <LocalComputeBar environmentId={envId} rpcClient={rpcClient} />
          </RegistryProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(getTelemetry).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("42/128 GB");
      expect(container.querySelector('[data-slot="local-compute-unload-button"]')).toBeNull();

      // 2. Unmount (navigating to Settings) and simulate Settings -> Local models applying a new deep lane.
      await act(async () => {
        root.unmount();
      });
      const updatedPolicy = {
        ...tunedPolicy,
        laneModels: {
          ...tunedPolicy.laneModels,
          deep: { serverId: ollamaId, modelId: "gemma4:26b" },
        },
      };
      updateCachedLocalComputePolicy(envId, updatedPolicy);

      // 3. Remount (Browser Back) while the fresh getTelemetry RPC is still pending.
      root = createRoot(container);
      await act(async () => {
        root.render(
          <RegistryProvider>
            <LocalComputeBar environmentId={envId} rpcClient={rpcClient} />
          </RegistryProvider>,
        );
        await Promise.resolve();
      });

      expect(getTelemetry).toHaveBeenCalledTimes(2);
      // Immediately renders cached real RAM (never flashes 0/0 GB or phantom Unload button).
      expect(container.textContent).toContain("42/128 GB");
      expect(container.textContent).not.toContain("0/0 GB");
      expect(container.querySelector('[data-slot="local-compute-unload-button"]')).toBeNull();

      // Open the real popover in DOM while refresh is still in flight — must show real RAM, 0 loaded, and persisted lanes!
      const triggerButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Open local model switcher and compute telemetry"]',
      );
      expect(triggerButton).not.toBeNull();
      await act(async () => {
        triggerButton?.click();
        await Promise.resolve();
      });

      expect(getTelemetry).toHaveBeenCalledTimes(3);
      const popover = document.body.querySelector<HTMLElement>(
        '[data-slot="task-model-switcher-popover"]',
      );
      expect(popover).not.toBeNull();
      expect(popover?.textContent).toContain("UNIFIED RAM");
      expect(popover?.textContent).toContain("42.1 / 128 GB");
      expect(popover?.textContent).not.toContain("0.0 / 0 GB");
      expect(popover?.textContent).toContain("0 loaded");

      const quickSelect = popover?.querySelector<HTMLSelectElement>(
        'select[aria-label="Quick lane model"]',
      );
      const deepSelect = popover?.querySelector<HTMLSelectElement>(
        'select[aria-label="Deep lane model"]',
      );
      expect(quickSelect?.value).toBe(`${ollamaId}\u0000qwen3:8b`);
      expect(deepSelect?.value).toBe(`${ollamaId}\u0000gemma4:26b`);

      // 4. Resolve pending background refreshes and confirm live state updates smoothly.
      await act(async () => {
        const refreshedSnapshot: LocalComputeTelemetrySnapshot = {
          ...unloadedSnapshot,
          policy: updatedPolicy,
          memory: { ...unloadedSnapshot.memory, usedGb: 48.0, availableGb: 80.0 },
        };
        for (const resolve of pendingResolvers) {
          resolve(refreshedSnapshot);
        }
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container.textContent).toContain("48/128 GB");
      expect(popover?.textContent).toContain("48.0 / 128 GB");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders pooled cluster memory badge in LocalComputeBar and remote Load/Unload in TaskModelSwitcherPopover", async () => {
    const macEnv = EnvironmentId.make("env-mac");
    const linuxEnv = EnvironmentId.make("env-linux");
    const linuxSrv = InferenceServerId.make("ollama-linux");
    const clusterSummary: ClusterSummarySnapshot = {
      capturedAt: "2026-12-31T00:00:00.000Z",
      onlineCount: 2,
      offlineCount: 0,
      totalUsableMemoryGb: 152,
      usedMemoryGb: 50,
      totalAvailableMemoryGb: 102,
      nodes: [
        {
          environmentId: macEnv,
          label: "Mac Studio",
          status: "online",
          lastSeenAt: "2026-12-31T00:00:00.000Z",
          memory: sampleSnapshot.memory,
          loadedModels: sampleSnapshot.loadedModels,
          availableModels: sampleSnapshot.availableModels,
          activeModel: sampleSnapshot.activeModel,
          tokensPerSecond: 64.2,
          activeQueueDepth: 0,
          isLocalHost: true,
        },
        {
          environmentId: linuxEnv,
          label: "Linux RTX",
          status: "online",
          lastSeenAt: "2026-12-31T00:00:00.000Z",
          memory: {
            totalGb: 64,
            usedGb: 16,
            availableGb: 48,
            unifiedMemory: false,
            vramTotalGb: 24,
            vramUsedGb: 8,
          },
          loadedModels: [{ serverId: linuxSrv, modelId: "qwen3:8b" }],
          availableModels: [
            {
              serverId: linuxSrv,
              serverName: "Ollama Linux",
              baseUrl: "http://100.64.0.5:11434/v1",
              modelId: "qwen3:8b",
              sizeBytes: 5_200_000_000,
            },
          ],
          activeModel: null,
          tokensPerSecond: 92,
          activeQueueDepth: 1,
          isLocalHost: false,
        },
      ],
    };

    const controller: LocalComputeBarController = {
      snapshot: sampleSnapshot,
      activeEnvironmentId: macEnv,
      clusterSummary,
      onRefresh: vi.fn(),
      onSwitchModel: vi.fn(),
      onUnloadModel: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onPreviewRoute: vi.fn(),
    };

    await act(async () => {
      renderer = create(<LocalComputeBar controller={controller} />);
    });

    const barText = textOf(renderer!);
    expect(barText).toContain("2 nodes · 50/152 GB pooled");

    const onRemoteSwitchModel = vi.fn();
    const onRemoteUnloadModel = vi.fn();
    await act(async () => {
      renderer!.unmount();
      renderer = create(
        <TaskModelSwitcherPopover
          snapshot={sampleSnapshot}
          activeEnvironmentId={macEnv}
          clusterNodes={clusterSummary.nodes}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onRemoteSwitchModel={onRemoteSwitchModel}
          onRemoteUnloadModel={onRemoteUnloadModel}
          onUpdatePolicy={vi.fn()}
          onPreviewRoute={vi.fn()}
        />,
      );
    });

    const linuxTab = renderer!.root
      .findAll((node) => node.type === "button" && node.props["data-slot"] === "cluster-node-tab")
      .find((node) =>
        node
          .findAll((child) => typeof child.type === "string")
          .some((child) => child.children?.includes("Linux RTX")),
      );
    expect(linuxTab).toBeDefined();
    await act(async () => {
      linuxTab!.props.onClick();
    });

    const remoteLoadBtn = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Load qwen3:8b on Linux RTX",
    );
    const remoteUnloadBtn = renderer!.root.find(
      (node) =>
        node.type === "button" && node.props["aria-label"] === "Unload qwen3:8b on Linux RTX",
    );

    await act(async () => {
      remoteLoadBtn.props.onClick();
      remoteUnloadBtn.props.onClick();
    });

    expect(onRemoteSwitchModel).toHaveBeenCalledWith(linuxEnv, linuxSrv, "qwen3:8b");
    expect(onRemoteUnloadModel).toHaveBeenCalledWith(linuxEnv, linuxSrv, "qwen3:8b");
  });
});
