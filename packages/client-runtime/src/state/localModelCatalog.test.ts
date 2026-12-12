import { describe, expect, it } from "vite-plus/test";

import catalog from "./localModelCatalog.json" with { type: "json" };
import { LOCAL_MODEL_CATALOG, suggestLocalModels } from "./localModelCatalog.ts";

const GIB = 1024 ** 3;
const mac = (gib: number) => ({ totalMemoryBytes: gib * GIB, unifiedMemory: true, gpus: [] });
const tags = (hardware: Parameters<typeof suggestLocalModels>[0]) =>
  suggestLocalModels(hardware).map(({ model, estimate }) => `${model.tag} ${estimate.verdict}`);

describe("local model catalog", () => {
  it("records where and when each entry was checked on ollama.com", () => {
    expect(new Set(catalog.models.map(({ tag }) => tag)).size).toBe(catalog.models.length);
    for (const entry of catalog.models) {
      expect(entry.sources.length).toBeGreaterThan(0);
      for (const source of entry.sources)
        expect(source).toMatch(/^https:\/\/ollama\.com\/library\//);
      expect(entry.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(LOCAL_MODEL_CATALOG.every((model) => model.kvCacheBytesPerToken !== undefined)).toBe(
      true,
    );
  });

  it("suggests the largest model that fits first, then tight ones, and nothing too big", () => {
    expect(tags(mac(8))).toEqual([]);
    expect(tags(mac(16))).toEqual(["qwen3:8b tight"]);
    expect(tags(mac(32))).toEqual([
      "gpt-oss:20b fits",
      "qwen3:14b fits",
      "qwen3:8b fits",
      "devstral-small-2:24b tight",
    ]);
    expect(tags(mac(64))[0]).toBe("qwen3-coder:30b fits");
    expect(tags(mac(64))).not.toContain("gpt-oss:120b tight");
    expect(tags(mac(128))[0]).toBe("gpt-oss:120b fits");
  });

  it("counts gpt-oss's sliding-window layers at their 128-token window", () => {
    const gptOss = LOCAL_MODEL_CATALOG.find((model) => model.tag === "gpt-oss:20b");
    expect(gptOss?.kvCacheBytesPerToken).toBe(12 * 8 * 128 * 2);
    expect(gptOss?.kvCacheWindowBytes).toBe(12 * 8 * 128 * 2 * 128);
    expect(tags(mac(24))).toContain("gpt-oss:20b tight");
  });

  it("judges a graphics card by its own memory", () => {
    const rtx4090 = {
      totalMemoryBytes: 64 * GIB,
      unifiedMemory: false,
      gpus: [{ name: "NVIDIA GeForce RTX 4090", memoryBytes: 24_564 * 1024 ** 2 }],
    };
    expect(tags(rtx4090).slice(0, 2)).toEqual(["devstral-small-2:24b fits", "gpt-oss:20b fits"]);
  });
});
