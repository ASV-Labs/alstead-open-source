import { describe, expect, it } from "vite-plus/test";

import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  LOCAL_MODEL_CATALOG,
  UNIFIED_LOCAL_MODEL_CATALOG,
  estimateTokensPerSecond,
  suggestLocalModels,
} from "./localModelCatalog.ts";

const GIB = 1024 ** 3;
const mac = (gib: number) => ({ totalMemoryBytes: gib * GIB, unifiedMemory: true, gpus: [] });
const tags = (
  hardware: Parameters<typeof suggestLocalModels>[0],
  limit?: number,
  options?: { readonly includeAbliterated?: boolean },
) =>
  suggestLocalModels(hardware, limit, options).map(
    ({ model, estimate }) => `${model.tag} ${estimate.verdict}`,
  );

describe("local model catalog (client-runtime consolidated)", () => {
  it("delegates to @alstead/contracts UNIFIED_LOCAL_MODEL_CATALOG with late-Dec 2026 baseline", () => {
    expect(LOCAL_MODEL_CATALOG.length).toBe(UNIFIED_LOCAL_MODEL_CATALOG.length);
    expect(new Set(LOCAL_MODEL_CATALOG.map(({ tag }) => tag)).size).toBe(
      LOCAL_MODEL_CATALOG.length,
    );

    const modelTags = LOCAL_MODEL_CATALOG.map((m) => m.tag);
    expect(modelTags).toContain("qwen4:35b-a3b");
    expect(modelTags).toContain("gemma4:26b");
    expect(modelTags).toContain("deepseek-v4.1-flash");

    for (const entry of UNIFIED_LOCAL_MODEL_CATALOG) {
      expect(entry.sources.length).toBeGreaterThan(0);
      for (const source of entry.sources) {
        expect(source).toMatch(/^https:\/\/(ollama\.com|huggingface\.co)\//);
      }
      expect(entry.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.kvCacheBytesPerToken).toBeDefined();
    }

    expect(ABLITERATED_ACCURACY_DISCLAIMER).toBe(
      "Changed by others to refuse fewer requests, and can be less accurate than the original.",
    );
  });

  it("suggests largest fitting standard models first, then tight ones, and excludes abliterated by default", () => {
    expect(tags(mac(8))).toEqual(["lfm3:1.7b fits", "qwen3.5:4b tight"]);
    expect(tags(mac(16), 10).some((t) => t.startsWith("qwen3.5:9b"))).toBe(true);

    const mac32 = suggestLocalModels(mac(32));
    expect(mac32.length).toBeGreaterThan(0);
    expect(mac32.every((s) => s.model.catalogKind === "standard")).toBe(true);
    expect(mac32[0]?.estimate.verdict).toBe("fits");

    const mac64 = tags(mac(64), 10);
    expect(mac64).toContain("qwen4:35b-a3b fits");
    expect(mac64).not.toContain("gpt-oss:120b tight");

    expect(tags(mac(128), 10)).toContain("gpt-oss:120b fits");

    const withAbliterated = suggestLocalModels(mac(64), 25, { includeAbliterated: true });
    expect(withAbliterated.some((s) => s.model.catalogKind === "abliterated")).toBe(true);
  });

  it("counts gpt-oss's sliding-window layers at their 128-token window", () => {
    const gptOss = LOCAL_MODEL_CATALOG.find((model) => model.tag === "gpt-oss:20b");
    expect(gptOss?.kvCacheBytesPerToken).toBe(12 * 8 * 128 * 2);
    expect(gptOss?.kvCacheWindowBytes).toBe(12 * 8 * 128 * 2 * 128);
    expect(tags(mac(24), 10)).toContain("gpt-oss:20b tight");
  });

  it("judges a graphics card by its own memory and attaches pre-download tok/s estimates", () => {
    const rtx4090 = {
      totalMemoryBytes: 64 * GIB,
      unifiedMemory: false,
      gpus: [{ name: "NVIDIA GeForce RTX 4090", memoryBytes: 24_564 * 1024 ** 2 }],
    };
    const suggestions = suggestLocalModels(rtx4090, 6);
    expect(suggestions.slice(0, 2).map((s) => `${s.model.tag} ${s.estimate.verdict}`)).toEqual([
      "gemma4:26b fits",
      "devstral-small-2:24b fits",
    ]);
    expect(suggestions[0]?.estimatedTokPerSec).not.toBeNull();
    expect(estimateTokensPerSecond(suggestions[0]!.model, rtx4090)).not.toBeNull();
  });
});
