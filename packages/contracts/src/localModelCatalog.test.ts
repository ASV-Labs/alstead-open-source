import { describe, expect, it } from "vite-plus/test";

import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  estimateTokensPerSecond,
  filterModelsByUseCase,
  modelBudgetBytes,
  rateFit,
  rateUnifiedCatalog,
  selectBestModelForUseCase,
  suggestUnifiedLocalModels,
  trendingMatchesUseCase,
  UNIFIED_LOCAL_MODEL_CATALOG,
} from "./localModelCatalog.ts";
import type { LocalModelsHardware } from "./localModels.ts";

const GiB = 2 ** 30;

function mac(
  totalGiB: number,
  freeDiskGiB: number | null = 500,
  gpuName = "Apple M4 Max",
): LocalModelsHardware {
  const totalMemoryBytes = totalGiB * GiB;
  const base = {
    platform: "darwin",
    arch: "arm64",
    cpuModel: gpuName,
    cpuCount: 16,
    totalMemoryBytes,
    unifiedMemory: true,
    gpuName,
    gpuMemoryBytes: null,
    freeDiskBytes: freeDiskGiB === null ? null : freeDiskGiB * GiB,
  };
  return { ...base, modelBudgetBytes: modelBudgetBytes(base) };
}

describe("unified local model catalog", () => {
  it("contains late-Dec 2026 standard models and hardware-graded abliterated entries with provenance", () => {
    const tags = UNIFIED_LOCAL_MODEL_CATALOG.map((m) => m.tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags).toContain("qwen4:35b-a3b");
    expect(tags).toContain("gemma4:26b");
    expect(tags).toContain("deepseek-v4.1-flash");

    const abliterated = UNIFIED_LOCAL_MODEL_CATALOG.filter((m) => m.catalogKind === "abliterated");
    expect(abliterated.length).toBeGreaterThanOrEqual(3);
    for (const entry of abliterated) {
      expect(entry.provenance).toBeDefined();
      expect(entry.provenance?.abliteratedBy.length).toBeGreaterThan(0);
      expect(entry.provenance?.baseModel.length).toBeGreaterThan(0);
      expect(entry.provenance?.sourceUrl).toMatch(/^https:\/\//);
    }

    expect(ABLITERATED_ACCURACY_DISCLAIMER).toBe(
      "Changed by others to refuse fewer requests, and can be less accurate than the original.",
    );

    for (const entry of UNIFIED_LOCAL_MODEL_CATALOG) {
      expect(entry.kvCacheBytesPerToken).toBeDefined();
      expect(entry.sources.length).toBeGreaterThan(0);
      expect(entry.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("estimates higher tok/s for MoE models than dense models of similar size and null on CPU-only", () => {
    const hw = mac(64);
    const moe = UNIFIED_LOCAL_MODEL_CATALOG.find((m) => m.tag === "qwen4:35b-a3b")!;
    const dense = UNIFIED_LOCAL_MODEL_CATALOG.find((m) => m.tag === "qwen3.8:27b")!;
    const moeSpeed = estimateTokensPerSecond(moe, hw);
    const denseSpeed = estimateTokensPerSecond(dense, hw);

    expect(moeSpeed).not.toBeNull();
    expect(denseSpeed).not.toBeNull();
    expect(moeSpeed!.minTokPerSec).toBeGreaterThan(denseSpeed!.maxTokPerSec);

    const cpuOnly: LocalModelsHardware = {
      platform: "linux",
      arch: "x64",
      cpuModel: "x86_64",
      cpuCount: 16,
      totalMemoryBytes: 64 * GiB,
      unifiedMemory: false,
      gpuName: null,
      gpuMemoryBytes: null,
      freeDiskBytes: 500 * GiB,
      modelBudgetBytes: 0,
    };
    expect(estimateTokensPerSecond(moe, cpuOnly)).toBeNull();
    expect(rateFit(moe.downloadBytes, cpuOnly)).toBe("tight");
  });

  it("never auto-recommends abliterated models and respects disk space & installed flags", () => {
    const { recommendedTag, models } = rateUnifiedCatalog(mac(64), ["qwen4:35b-a3b"]);
    expect(recommendedTag).toBe("qwen4:35b-a3b");
    expect(models.find((m) => m.tag === "qwen4:35b-a3b")?.installed).toBe(true);
    expect(models.find((m) => m.tag === recommendedTag)?.catalogKind).toBe("standard");
    expect(models.filter((m) => m.recommended)).toHaveLength(1);
    expect(models.find((m) => m.tag === "qwen4:35b-a3b")?.estimatedTokPerSec).not.toBeNull();
  });

  it("suggestUnifiedLocalModels computes KV-cache-accurate suggestions and excludes abliterated and diffusion models by default", () => {
    const suggestions = suggestUnifiedLocalModels({
      totalMemoryBytes: 64 * GiB,
      unifiedMemory: true,
      gpus: [],
    });
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.every((s) => s.model.catalogKind === "standard")).toBe(true);
    expect(suggestions.every((s) => s.model.runtime === "ollama" && s.model.toolCalling)).toBe(
      true,
    );
    expect(suggestions.every((s) => s.estimate.verdict !== "too-big")).toBe(true);
  });

  it("filters models and picks hardware-appropriate best models for Coding, Image Generation, and Video Generation", () => {
    const { models } = rateUnifiedCatalog(mac(64), []);

    const codingModels = filterModelsByUseCase(models, "coding");
    expect(codingModels.length).toBeGreaterThan(0);
    const bestCoding = selectBestModelForUseCase(models, "coding", 500 * GiB);
    expect(bestCoding).not.toBeNull();
    expect(bestCoding?.fit).toBe("fits");
    expect(bestCoding?.tasks).toContain("coding");

    const imageModels = filterModelsByUseCase(models, "image_generation");
    expect(imageModels.map((m) => m.tag)).toContain("x/flux2-klein:9b");
    expect(imageModels.map((m) => m.tag)).toContain("x/z-image-turbo");
    expect(imageModels.every((m) => m.estimatedTokPerSec === null)).toBe(true);
    const bestImage = selectBestModelForUseCase(models, "image_generation", 500 * GiB);
    expect(bestImage?.tag).toBe("x/flux2-klein:9b");
    expect(bestImage?.runtime).toBe("ollama");

    const videoModels = filterModelsByUseCase(models, "video_generation");
    expect(videoModels.map((m) => m.tag)).toContain("hf.co/Wan-AI/Wan2.2-T2V-14B");
    expect(videoModels.every((m) => m.runtime === "diffusers")).toBe(true);
    expect(videoModels.every((m) => m.estimatedTokPerSec === null)).toBe(true);
    const bestVideo = selectBestModelForUseCase(models, "video_generation", 500 * GiB);
    expect(bestVideo?.tag).toBe("hf.co/Wan-AI/Wan2.2-T2V-14B");

    // 16 GB laptop should downgrade video recommendation to a smaller model that fits.
    const { models: smallMacModels } = rateUnifiedCatalog(mac(16), []);
    const bestSmallVideo = selectBestModelForUseCase(smallMacModels, "video_generation", 500 * GiB);
    expect(bestSmallVideo?.tag).toBe("hf.co/Lightricks/LTX-Video-2B");

    expect(
      trendingMatchesUseCase(
        {
          name: "FLUX.2-dev",
          tag: "hf.co/bfl/FLUX.2-dev:Q4_K_M",
          modalityTags: ["image_generation"],
        },
        "image_generation",
      ),
    ).toBe(true);
    expect(
      trendingMatchesUseCase(
        {
          name: "Wan2.2-T2V-14B",
          tag: "hf.co/Wan-AI/Wan2.2-T2V-14B",
          modalityTags: ["video_generation"],
        },
        "coding",
      ),
    ).toBe(false);
  });
});
