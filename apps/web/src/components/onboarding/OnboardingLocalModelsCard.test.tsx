// @vitest-environment jsdom
import {
  EnvironmentId,
  type LocalModelsScanResult,
  modelBudgetBytes,
  rateUnifiedCatalog,
} from "@alstead/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    localModelsScan: () => null,
    localModelsPullStatus: () => null,
    localModelsPull: "localModelsPull",
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: {} })),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

import { OnboardingLocalModelsCard } from "./OnboardingLocalModelsCard";

const GIB = 1024 ** 3;

describe("OnboardingLocalModelsCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows detected local models, lets users toggle Coding / Image Gen / Video Gen, and triggers install", async () => {
    const baseHw = {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M5 Max",
      cpuCount: 18,
      totalMemoryBytes: 128 * GIB,
      unifiedMemory: true,
      gpuName: "Apple M5 Max",
      gpuMemoryBytes: null,
      freeDiskBytes: 500 * GIB,
    };
    const hw = { ...baseHw, modelBudgetBytes: modelBudgetBytes(baseHw) };
    const { models, recommendedTag } = rateUnifiedCatalog(hw, ["qwen3-coder:30b"]);

    const scan: LocalModelsScanResult = {
      scannedAt: Date.now(),
      hardware: hw,
      ollama: {
        status: "running",
        version: "0.40.21",
        installed: [{ name: "qwen3-coder:30b", sizeBytes: 19 * GIB }],
      },
      lmStudio: { status: "not_running", installed: [] },
      mlx: { status: "not_running", installed: [] },
      models,
      recommendedTag,
    };

    const onInstall = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <OnboardingLocalModelsCard
          environmentId={EnvironmentId.make("env-1")}
          testOverrides={{ scan, pulls: { pulls: [] }, canOperate: true, onInstall }}
        />,
      );
    });

    expect(container.textContent).toContain("Local Models");
    expect(container.textContent).toContain("$0 · Private");
    expect(container.textContent).toContain("Ready");
    expect(container.textContent).toContain("1 local model ready");

    // Expand inline local setup panel
    const toggleBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Models"),
    );
    expect(toggleBtn).toBeDefined();
    await act(async () => toggleBtn!.click());

    // Defaults to Coding best pick (Qwen3 Coder Next on 128 GB Mac)
    expect(container.textContent).toContain("Qwen3 Coder Next");
    const installBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Install"),
    );
    expect(installBtn).toBeDefined();
    await act(async () => installBtn!.click());
    expect(onInstall).toHaveBeenCalledWith("qwen3-coder-next");

    // Switch to Image Gen
    const imageBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Image Gen"),
    );
    await act(async () => imageBtn!.click());
    expect(container.textContent).toContain("FLUX.2 [klein] 9B");

    // Switch to Video Gen
    const videoBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Video Gen"),
    );
    await act(async () => videoBtn!.click());
    expect(container.textContent).toContain("Wan 2.2 14B (T2V/I2V)");
    expect(container.textContent).toContain("Copy repo ID");
  });
});
