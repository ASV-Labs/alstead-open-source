// @vitest-environment jsdom
import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  type LocalModelsScanResult,
  type LocalModelsTrendingResult,
  modelBudgetBytes,
  rateUnifiedCatalog,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { LocalModelsSettingsPanel } from "./LocalModelsSettings";

const GIB = 1024 ** 3;

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: (opts?: {
    select?: (loc: { pathname: string; hash: string; state: Record<string, unknown> }) => unknown;
  }) => {
    const loc = { pathname: "/settings/local-models", hash: "", state: {} };
    return opts?.select ? opts.select(loc) : loc;
  },
}));

vi.mock("./InferenceSettings", () => ({
  ModelServersSettings: () => <div data-testid="mock-model-servers" />,
}));

vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({ environment: null }),
  useOptionalSettingsScope: () => null,
}));

vi.mock("./useLocalModelAccess", () => ({
  useLocalModelAccessByComputer: () => [[]],
}));

describe("LocalModelsSettingsPanel", () => {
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

  it("renders Ollama/LM Studio/MLX status, 3 plain-English tiers with tok/s, abliterated provenance+disclaimer, opt-out trending, and custom tag pulls", async () => {
    const baseHw = {
      platform: "darwin",
      arch: "arm64",
      cpuModel: "Apple M4 Max",
      cpuCount: 16,
      totalMemoryBytes: 64 * GIB,
      unifiedMemory: true,
      gpuName: "Apple M4 Max",
      gpuMemoryBytes: null,
      freeDiskBytes: 500 * GIB,
    };
    const hw = { ...baseHw, modelBudgetBytes: modelBudgetBytes(baseHw) };
    const { models, recommendedTag } = rateUnifiedCatalog(hw, ["qwen4:35b-a3b"]);

    const scanResult: LocalModelsScanResult = {
      scannedAt: Date.now(),
      hardware: hw,
      ollama: {
        status: "running",
        version: "0.9.0",
        installed: [{ name: "qwen4:35b-a3b", sizeBytes: 23 * GIB }],
      },
      lmStudio: {
        status: "running",
        installed: [{ name: "lmstudio-community/Gemma-4-12B-GGUF", sizeBytes: 7 * GIB }],
      },
      mlx: {
        status: "running",
        installed: [{ name: "mlx-community/Qwen3.5-9B-4bit", sizeBytes: 5 * GIB }],
      },
      models,
      recommendedTag,
    };

    const trendingResult: LocalModelsTrendingResult = {
      enabled: true,
      fetchedAt: "2026-12-30T12:00:00.000Z",
      models: [
        {
          id: "hf:bartowski/DeepSeek-V4.1-Flash-GGUF",
          tag: "hf.co/bartowski/DeepSeek-V4.1-Flash-GGUF:Q4_K_M",
          name: "DeepSeek-V4.1-Flash",
          author: "bartowski",
          downloadsMonthly: 55_000,
          likes: 320,
          sizeBytesEstimate: 16_000_000_000,
          modalityTags: ["coding"],
          source: "huggingface",
          url: "https://huggingface.co/bartowski/DeepSeek-V4.1-Flash-GGUF",
          fit: "fits",
          estimatedTokPerSec: { min: 60, max: 85 },
        },
      ],
    };

    const onInstall = vi.fn(async () => {});
    const onToggleTrending = vi.fn(async () => {});

    await act(async () => {
      root.render(
        <RegistryProvider>
          <LocalModelsSettingsPanel
            testOverrides={{
              scan: scanResult,
              pulls: { pulls: [] },
              trending: trendingResult,
              canOperate: true,
              canWriteSettings: true,
              onInstall,
              onToggleTrending,
            }}
          />
        </RegistryProvider>,
      );
    });

    // Multi-engine detection
    expect(container.textContent).toContain("1 weight detected");
    expect(container.textContent).toContain("1 local MLX weight detected");

    // 3 plain-English tiers & tok/s
    expect(container.textContent).toContain("Fast & smaller");
    expect(container.textContent).toContain("Sweet spot — Recommended");
    expect(container.textContent).toContain("Larger & smarter");
    expect(container.textContent).toContain("tok/s");

    // Abliterated disclaimer & expandable provenance
    expect(container.textContent).toContain("Abliterated / Uncensored models");
    expect(container.textContent).toContain(ABLITERATED_ACCURACY_DISCLAIMER);

    const showBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Show ("),
    );
    expect(showBtn).toBeDefined();
    await act(async () => {
      showBtn!.click();
    });
    expect(container.textContent).toContain("huihui-ai");
    expect(container.textContent).toContain("Qwen/Qwen4-35B-A3B");

    // Popular right now feed + 1-click Turn off
    expect(container.textContent).toContain("DeepSeek-V4.1-Flash");
    expect(container.textContent).toContain("~60–85 tok/s");
    const turnOffBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Turn off"),
    );
    await act(async () => {
      turnOffBtn!.click();
    });
    expect(onToggleTrending).toHaveBeenCalledWith(false);
    expect(container.textContent).toContain("Popular right now is turned off");

    // Custom tag pull
    const customInput = container.querySelector(
      'input[aria-label="Custom model tag"]',
    ) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(customInput, "hf.co/Org/Model:Quant");
      customInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const pullBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Pull",
    );
    await act(async () => {
      pullBtn!.click();
    });
    expect(onInstall).toHaveBeenCalledWith("hf.co/Org/Model:Quant");

    // Use-case filter toggles: Coding, Image Generation, Video Generation
    const findUseCaseButton = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith(label),
      );

    const codingBtn = findUseCaseButton("Coding");
    expect(codingBtn).toBeDefined();
    await act(async () => {
      codingBtn!.click();
    });
    expect(container.textContent).toContain("Best pick for Coding");
    expect(codingBtn?.getAttribute("aria-pressed")).toBe("true");

    const imageBtn = findUseCaseButton("Image Generation");
    expect(imageBtn).toBeDefined();
    await act(async () => {
      imageBtn!.click();
    });
    expect(container.textContent).toContain("Best pick for Image Generation");
    expect(container.textContent).toContain("FLUX.2 [klein] 9B");
    expect(container.textContent).toContain("Z-Image Turbo 6B");

    const videoBtn = findUseCaseButton("Video Generation");
    expect(videoBtn).toBeDefined();
    await act(async () => {
      videoBtn!.click();
    });
    expect(container.textContent).toContain("Best pick for Video Generation");
    expect(container.textContent).toContain("Wan 2.2 14B (T2V/I2V)");
    expect(container.textContent).toContain("Copy repo ID");
    expect(container.textContent).toContain("ComfyUI / Diffusers");
  });
});
