import { describe, expect, it } from "vite-plus/test";

import { LOCAL_MODEL_CATALOG, modelBudgetBytes, rateCatalog, rateFit } from "./catalog.ts";

const GiB = 2 ** 30;

function mac(totalGiB: number, freeDiskGiB: number | null = 500) {
  const totalMemoryBytes = totalGiB * GiB;
  const hardware = {
    platform: "darwin",
    arch: "arm64",
    cpuModel: "Apple M4 Max",
    cpuCount: 16,
    totalMemoryBytes,
    unifiedMemory: true,
    gpuName: null,
    gpuMemoryBytes: null,
    freeDiskBytes: freeDiskGiB === null ? null : freeDiskGiB * GiB,
    modelBudgetBytes: 0,
  };
  return { ...hardware, modelBudgetBytes: modelBudgetBytes(hardware) };
}

describe("local model catalog", () => {
  it("gives Apple Silicon two thirds of memory up to 36 GB and three quarters above", () => {
    expect(
      modelBudgetBytes({ totalMemoryBytes: 32 * GiB, unifiedMemory: true, gpuMemoryBytes: null }),
    ).toBe(Math.floor(32 * GiB * 0.66));
    expect(
      modelBudgetBytes({ totalMemoryBytes: 64 * GiB, unifiedMemory: true, gpuMemoryBytes: null }),
    ).toBe(Math.floor(64 * GiB * 0.75));
  });

  it("never says a CPU-only machine fits a model fully", () => {
    const cpu = { totalMemoryBytes: 64 * GiB, modelBudgetBytes: 0 };
    expect(rateFit(3_000_000_000, cpu)).toBe("tight");
  });

  it("recommends the best tool-calling model that fits a 64 GB Mac", () => {
    const { recommendedTag, models } = rateCatalog(mac(64), []);
    expect(recommendedTag).toBe("qwen3.6:35b");
    expect(models.find((m) => m.tag === "qwen3.5:122b")?.fit).toBe("too_big");
    expect(models.filter((m) => m.recommended)).toHaveLength(1);
  });

  it("recommends a small model on a 16 GB Mac and marks installed models", () => {
    const { recommendedTag, models } = rateCatalog(mac(16), ["qwen3.5:9b"]);
    expect(recommendedTag).toBe("qwen3.5:9b");
    expect(models.find((m) => m.tag === "qwen3.5:9b")?.installed).toBe(true);
  });

  it("skips models that won't fit on disk unless they are already installed", () => {
    const { recommendedTag } = rateCatalog(mac(64, 10), []);
    // 10 GB free: the 23 GB pick is skipped for the best model that fits on disk.
    expect(recommendedTag).toBe("qwen3.5:9b");
  });

  it("keeps every catalog entry plausible", () => {
    for (const model of LOCAL_MODEL_CATALOG) {
      expect(model.tag).toMatch(/^[a-z0-9.-]+(:[a-z0-9.-]+)?$/);
      expect(model.downloadBytes).toBeGreaterThan(500_000_000);
      expect(model.goodFor.length).toBeGreaterThan(0);
    }
  });
});
