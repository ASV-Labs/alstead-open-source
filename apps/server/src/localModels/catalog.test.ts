import { describe, expect, it } from "vite-plus/test";

import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  LOCAL_MODEL_CATALOG,
  UNIFIED_LOCAL_MODEL_CATALOG,
  estimateTokensPerSecond,
  modelBudgetBytes,
  rateCatalog,
  rateFit,
} from "./catalog.ts";
import { OLLAMA_TAG } from "./ollamaClient.ts";

const GiB = 2 ** 30;

function mac(totalGiB: number, freeDiskGiB: number | null = 500, gpuName = "Apple M4 Max") {
  const totalMemoryBytes = totalGiB * GiB;
  const hardware = {
    platform: "darwin",
    arch: "arm64",
    cpuModel: gpuName,
    cpuCount: 16,
    totalMemoryBytes,
    unifiedMemory: true,
    gpuName,
    gpuMemoryBytes: null,
    freeDiskBytes: freeDiskGiB === null ? null : freeDiskGiB * GiB,
    modelBudgetBytes: 0,
  };
  return { ...hardware, modelBudgetBytes: modelBudgetBytes(hardware) };
}

describe("local model catalog (server consolidated)", () => {
  it("delegates directly to @alstead/contracts UNIFIED_LOCAL_MODEL_CATALOG", () => {
    expect(LOCAL_MODEL_CATALOG).toBe(UNIFIED_LOCAL_MODEL_CATALOG);
    const tags = LOCAL_MODEL_CATALOG.map((m) => m.tag);
    expect(tags).toContain("qwen4:35b-a3b");
    expect(tags).toContain("gemma4:26b");
    expect(tags).toContain("deepseek-v4.1-flash");
    expect(ABLITERATED_ACCURACY_DISCLAIMER).toBe(
      "Changed by others to refuse fewer requests, and can be less accurate than the original.",
    );
  });

  it("gives Apple Silicon two thirds of memory up to 36 GB and three quarters above", () => {
    expect(
      modelBudgetBytes({ totalMemoryBytes: 32 * GiB, unifiedMemory: true, gpuMemoryBytes: null }),
    ).toBe(Math.floor(32 * GiB * 0.66));
    expect(
      modelBudgetBytes({ totalMemoryBytes: 64 * GiB, unifiedMemory: true, gpuMemoryBytes: null }),
    ).toBe(Math.floor(64 * GiB * 0.75));
  });

  it("never says a CPU-only machine fits a model fully and returns null tok/s on CPU-only", () => {
    const cpu = {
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
    expect(rateFit(3_000_000_000, cpu)).toBe("tight");
    expect(estimateTokensPerSecond(LOCAL_MODEL_CATALOG[0]!, cpu)).toBeNull();
  });

  it("recommends the best standard tool-calling model that fits a 64 GB Mac and never auto-recommends abliterated", () => {
    const { recommendedTag, models } = rateCatalog(mac(64), []);
    expect(recommendedTag).toBe("qwen4:35b-a3b");
    expect(models.find((m) => m.tag === "qwen3.5:122b")?.fit).toBe("too_big");
    expect(models.find((m) => m.tag === recommendedTag)?.catalogKind).toBe("standard");
    expect(models.filter((m) => m.recommended)).toHaveLength(1);
    expect(models.find((m) => m.tag === "qwen4:35b-a3b")?.estimatedTokPerSec).not.toBeNull();
  });

  it("recommends a small model on a 16 GB Mac and marks installed models", () => {
    const { recommendedTag, models } = rateCatalog(mac(16), ["qwen3.5:9b"]);
    expect(recommendedTag).toBe("gemma4:12b");
    expect(models.find((m) => m.tag === "qwen3.5:9b")?.installed).toBe(true);
  });

  it("skips models that won't fit on disk unless they are already installed", () => {
    const { recommendedTag } = rateCatalog(mac(64, 10), []);
    // 10 GiB free: models > ~9.7 GB are skipped for the best model that fits on disk.
    expect(recommendedTag).toBe("qwen3:14b");
  });

  it("keeps every catalog entry valid against the extended OLLAMA_TAG regex and abliterated provenance rules", () => {
    for (const model of LOCAL_MODEL_CATALOG) {
      expect(model.tag).toMatch(OLLAMA_TAG);
      expect(model.downloadBytes).toBeGreaterThan(500_000_000);
      expect(model.goodFor.length).toBeGreaterThan(0);
      if (model.catalogKind === "abliterated") {
        expect(model.provenance).toBeDefined();
        expect(model.provenance?.abliteratedBy.length).toBeGreaterThan(0);
        expect(model.provenance?.baseModel.length).toBeGreaterThan(0);
        expect(model.provenance?.sourceUrl).toMatch(/^https:\/\//);
      }
    }
  });
});
