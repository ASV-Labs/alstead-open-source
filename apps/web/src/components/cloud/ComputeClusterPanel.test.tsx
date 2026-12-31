// @vitest-environment jsdom
import {
  EnvironmentId,
  InferenceServerId,
  type ClusterSummarySnapshot,
  type LanModelSyncPullState,
} from "@alstead/contracts";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ComputeClusterPanelView, resolveLanSyncSourceBaseUrl } from "./ComputeClusterPanel";

const macEnv = EnvironmentId.make("env-mac");
const linuxEnv = EnvironmentId.make("env-linux");
const laptopEnv = EnvironmentId.make("env-laptop");
const macSrv = InferenceServerId.make("ollama-mac");
const linuxSrv = InferenceServerId.make("ollama-linux");

const sampleSummary: ClusterSummarySnapshot = {
  capturedAt: "2026-12-31T00:00:00.000Z",
  onlineCount: 2,
  offlineCount: 1,
  totalUsableMemoryGb: 152,
  usedMemoryGb: 48,
  totalAvailableMemoryGb: 104,
  nodes: [
    {
      environmentId: macEnv,
      label: "Mac Studio",
      status: "online",
      lastSeenAt: "2026-12-31T00:00:00.000Z",
      memory: {
        totalGb: 128,
        usedGb: 40,
        availableGb: 88,
        unifiedMemory: true,
      },
      loadedModels: [{ serverId: macSrv, modelId: "qwen3-coder:30b" }],
      availableModels: [
        {
          serverId: macSrv,
          serverName: "Ollama Mac",
          baseUrl: "http://127.0.0.1:11434/v1",
          modelId: "qwen3-coder:30b",
          sizeBytes: 18_500_000_000,
          quantization: "Q4_K_M",
        },
      ],
      activeModel: {
        serverId: macSrv,
        modelId: "qwen3-coder:30b",
        endpoint: "http://127.0.0.1:11434/v1",
      },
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
      loadedModels: [],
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
      tokensPerSecond: null,
      activeQueueDepth: 2,
      isLocalHost: false,
    },
    {
      environmentId: laptopEnv,
      label: "Travel MacBook",
      status: "offline",
      lastSeenAt: null,
      memory: { totalGb: 0, usedGb: 0, availableGb: 0, unifiedMemory: false },
      loadedModels: [],
      availableModels: [],
      activeModel: null,
      tokensPerSecond: null,
      activeQueueDepth: 0,
      isLocalHost: false,
    },
  ],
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
});

function nodeText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (node && typeof node === "object" && "children" in node) {
    return nodeText((node as { children?: unknown }).children);
  }
  return "";
}

describe("ComputeClusterPanel", () => {
  it("renders Online | Offline | X GB Memory you can use strip, per-node Load/Unload, and LAN Sync actions", async () => {
    const onRefresh = vi.fn();
    const onSwitchModel = vi.fn();
    const onUnloadModel = vi.fn();
    const onSyncOverLan = vi.fn();
    const pullsByNode = new Map<EnvironmentId, ReadonlyArray<LanModelSyncPullState>>([
      [
        linuxEnv,
        [
          {
            sourceBaseUrl: "http://100.64.0.2:3773",
            tag: "qwen3-coder:30b",
            transferToken: "tok",
            status: "transferring",
            bytesTransferred: 500,
            totalBytes: 1000,
          },
        ],
      ],
    ]);

    await act(async () => {
      renderer = create(
        <ComputeClusterPanelView
          summary={sampleSummary}
          pullsByNode={pullsByNode}
          onRefresh={onRefresh}
          onSwitchModel={onSwitchModel}
          onUnloadModel={onUnloadModel}
          onSyncOverLan={onSyncOverLan}
        />,
      );
    });

    const fullText = nodeText(renderer!.toJSON()).replace(/\s+/g, " ");
    expect(fullText).toContain("2 Online");
    expect(fullText).toContain("1 Offline");
    expect(fullText).toContain("104 GB Memory you can use");
    expect(fullText).toContain("Mac Studio");
    expect(fullText).toContain("Linux RTX");
    expect(fullText).toContain("Travel MacBook");
    expect(fullText).toContain("transferring (50%)");

    const loadLinuxBtn = renderer!.root.find(
      (n) => n.type === "button" && n.props["aria-label"] === "Load qwen3:8b on Linux RTX",
    );
    const unloadMacBtn = renderer!.root.find(
      (n) =>
        n.type === "button" && n.props["aria-label"] === "Unload qwen3-coder:30b on Mac Studio",
    );
    const syncToMacBtn = renderer!.root.find(
      (n) =>
        n.type === "button" && n.props["aria-label"] === "Sync qwen3:8b to Mac Studio over LAN",
    );

    await act(async () => {
      loadLinuxBtn.props.onClick();
      unloadMacBtn.props.onClick();
      syncToMacBtn.props.onClick();
    });

    expect(onSwitchModel).toHaveBeenCalledWith(linuxEnv, linuxSrv, "qwen3:8b");
    expect(onUnloadModel).toHaveBeenCalledWith(macEnv, macSrv, "qwen3-coder:30b");
    expect(onSyncOverLan).toHaveBeenCalledWith(linuxEnv, macEnv, "qwen3:8b");

    // Switch to Activity tab
    const activityTab = renderer!.root.find(
      (n) =>
        n.type === "button" &&
        n.props.role === "tab" &&
        n
          .findAll((child) => typeof child.type === "string")
          .some((child) => child.children?.includes("Activity")),
    );
    await act(async () => {
      activityTab.props.onClick();
    });

    const activityText = nodeText(renderer!.toJSON()).replace(/\s+/g, " ");
    expect(activityText).toContain("Queue depth: 2");
    expect(activityText).toContain("LAN Sync: qwen3-coder:30b");
  });

  it("resolves non-loopback LAN/Tailscale URL when syncing from a loopback-connected source node to a remote node", () => {
    // Source connected on loopback, but has a learned Tailscale or LAN direct endpoint -> uses non-loopback URL
    const resolvedTailnet = resolveLanSyncSourceBaseUrl({
      sourceEnvironmentId: macEnv,
      targetEnvironmentId: linuxEnv,
      sourceLabel: "Mac Studio",
      preparedHttpBaseUrl: "http://127.0.0.1:3773",
      directEndpointHttpBaseUrls: ["https://mac-studio.tail1234.ts.net"],
      routeHttpBaseUrls: ["http://127.0.0.1:3773", "http://192.168.1.42:3773"],
    });
    expect(resolvedTailnet).toEqual({
      ok: true,
      sourceBaseUrl: "https://mac-studio.tail1234.ts.net",
    });

    const resolvedLanRoute = resolveLanSyncSourceBaseUrl({
      sourceEnvironmentId: macEnv,
      targetEnvironmentId: linuxEnv,
      sourceLabel: "Mac Studio",
      preparedHttpBaseUrl: "http://localhost:3773",
      routeHttpBaseUrls: ["http://192.168.1.42:3773"],
    });
    expect(resolvedLanRoute).toEqual({
      ok: true,
      sourceBaseUrl: "http://192.168.1.42:3773",
    });

    // When ONLY loopback exists for a remote sync, refuses to send 127.0.0.1 and requires reachable URL
    const loopbackOnlyRejected = resolveLanSyncSourceBaseUrl({
      sourceEnvironmentId: macEnv,
      targetEnvironmentId: linuxEnv,
      sourceLabel: "Mac Studio",
      preparedHttpBaseUrl: "http://127.0.0.1:3773",
      routeHttpBaseUrls: ["http://localhost:3773"],
    });
    expect(loopbackOnlyRejected.ok).toBe(false);
    if (!loopbackOnlyRejected.ok) {
      expect(loopbackOnlyRejected.reason).toContain("No reachable LAN or Tailscale address");
    }

    // Rejects loopback explicit override for remote target, accepts private LAN override
    const loopbackOverrideRejected = resolveLanSyncSourceBaseUrl({
      sourceEnvironmentId: macEnv,
      targetEnvironmentId: linuxEnv,
      preparedHttpBaseUrl: "http://127.0.0.1:3773",
      explicitOverrideUrl: "http://127.0.0.1:3773",
    });
    expect(loopbackOverrideRejected.ok).toBe(false);

    const lanOverrideAccepted = resolveLanSyncSourceBaseUrl({
      sourceEnvironmentId: macEnv,
      targetEnvironmentId: linuxEnv,
      preparedHttpBaseUrl: "http://127.0.0.1:3773",
      explicitOverrideUrl: "http://192.168.1.50:3773",
    });
    expect(lanOverrideAccepted).toEqual({
      ok: true,
      sourceBaseUrl: "http://192.168.1.50:3773",
    });
  });

  it("renders manual LAN/Tailscale source URL prompt when manualSyncPrompt is active", async () => {
    const onSubmitManualSyncUrl = vi.fn();
    await act(async () => {
      renderer = create(
        <ComputeClusterPanelView
          summary={sampleSummary}
          manualSyncPrompt={{
            sourceEnvironmentId: macEnv,
            targetEnvironmentId: linuxEnv,
            sourceLabel: "Mac Studio",
            tag: "qwen3-coder:30b",
            reason: "No reachable LAN or Tailscale address found for Mac Studio.",
          }}
          onRefresh={vi.fn()}
          onSwitchModel={vi.fn()}
          onUnloadModel={vi.fn()}
          onSyncOverLan={vi.fn()}
          onSubmitManualSyncUrl={onSubmitManualSyncUrl}
          onDismissManualSyncPrompt={vi.fn()}
        />,
      );
    });

    const input = renderer!.root.find(
      (n) => n.type === "input" && n.props["aria-label"] === "Reachable LAN or Tailscale peer URL",
    );
    await act(async () => {
      input.props.onChange({ target: { value: "http://192.168.1.55:3773" } });
    });
    const form = renderer!.root.find((n) => n.type === "form");
    await act(async () => {
      form.props.onSubmit({ preventDefault: vi.fn() });
    });
    expect(onSubmitManualSyncUrl).toHaveBeenCalledWith(
      macEnv,
      linuxEnv,
      "qwen3-coder:30b",
      "http://192.168.1.55:3773",
    );
  });
});
