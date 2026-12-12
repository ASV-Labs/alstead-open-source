import { describe, expect, it } from "vite-plus/test";

import {
  estimateModelFit,
  kvCacheBytesPerToken,
  modelMemoryBudget,
  ollamaDefaultContextTokens,
  servedModelFit,
} from "./modelFit.ts";

const GIB = 1024 ** 3;
const GB = 1e9;
const mac = (gib: number) => ({ totalMemoryBytes: gib * GIB, unifiedMemory: true, gpus: [] });
const pc = (ramGib: number, vramMib: ReadonlyArray<number>) => ({
  totalMemoryBytes: ramGib * GIB,
  unifiedMemory: false,
  gpus: vramMib.map((mib) => ({ name: "NVIDIA GeForce RTX 4090", memoryBytes: mib * 1024 ** 2 })),
});

// Layouts as ollama.com/library's model metadata pages list them.
const qwen3_8b = kvCacheBytesPerToken({ layers: 36, kvHeads: 8, keyLength: 128, valueLength: 128 });
const qwen3Coder30b = kvCacheBytesPerToken({
  layers: 48,
  kvHeads: 4,
  keyLength: 128,
  valueLength: 128,
});

describe("kvCacheBytesPerToken", () => {
  it("counts a key and a value per KV head on every layer", () => {
    expect(qwen3_8b).toBe(36 * 8 * 256 * 2);
  });

  it("sums a per-layer list, where a hybrid model's other layers keep no cache", () => {
    const layers = Array.from({ length: 48 }, (_, index) => (index % 4 === 3 ? 2 : 0));
    expect(
      kvCacheBytesPerToken({ layers: 48, kvHeads: layers, keyLength: 256, valueLength: 256 }),
    ).toBe(12 * 2 * 512 * 2);
  });

  it("knows nothing from a layout without attention", () => {
    expect(
      kvCacheBytesPerToken({ layers: 0, kvHeads: 8, keyLength: 128, valueLength: 128 }),
    ).toBeUndefined();
  });
});

describe("modelMemoryBudget", () => {
  it("lets a Mac's GPU use two thirds of up to 32 GB and three quarters above", () => {
    expect(modelMemoryBudget(mac(16)).gpuBytes).toBeCloseTo((16 * GIB * 2) / 3);
    expect(modelMemoryBudget(mac(32)).gpuBytes).toBeCloseTo((32 * GIB * 2) / 3);
    expect(modelMemoryBudget(mac(64)).gpuBytes).toBe(48 * GIB);
  });

  it("counts every card's memory, with system memory to spill into", () => {
    const budget = modelMemoryBudget(pc(64, [24_564, 24_564]));
    expect(budget.gpuBytes).toBe(2 * 24_564 * 1024 ** 2);
    expect(budget.ceilingBytes).toBeCloseTo(budget.gpuBytes + 64 * GIB * 0.8);
  });

  it("uses system memory alone on a computer without a GPU it can read", () => {
    expect(modelMemoryBudget(pc(32, []))).toEqual({
      gpuBytes: 32 * GIB * 0.8,
      ceilingBytes: 32 * GIB * 0.8,
      hasGpu: false,
    });
  });
});

describe("ollamaDefaultContextTokens", () => {
  it("follows Ollama's tiers by GPU memory", () => {
    expect(ollamaDefaultContextTokens(modelMemoryBudget(mac(16)))).toBe(4096);
    expect(ollamaDefaultContextTokens(modelMemoryBudget(mac(48)))).toBe(32_768);
    expect(ollamaDefaultContextTokens(modelMemoryBudget(mac(128)))).toBe(262_144);
    // A computer without a GPU gets the smallest, however much memory it has.
    expect(ollamaDefaultContextTokens(modelMemoryBudget(pc(256, [])))).toBe(4096);
  });
});

describe("estimateModelFit", () => {
  it("fits with room to spare, is tight near the GPU's limit, and too big past what can spill", () => {
    const budget = modelMemoryBudget(mac(16));
    const at = (contextTokens: number) =>
      estimateModelFit(
        { weightsBytes: 5.2 * GB, kvCacheBytesPerToken: qwen3_8b, contextTokens },
        budget,
      )?.verdict;
    expect(at(4096)).toBe("fits");
    expect(at(32_768)).toBe("tight");
    expect(at(65_536)).toBe("too-big");
  });

  it("is tight when a model only runs by spilling from the card into system memory", () => {
    const estimate = estimateModelFit(
      { weightsBytes: 52 * GB, kvCacheBytesPerToken: 24_576, contextTokens: 32_768 },
      modelMemoryBudget(pc(64, [24_564])),
    );
    expect(estimate?.verdict).toBe("tight");
  });

  it("says only too big when the context's memory is unknown", () => {
    const budget = modelMemoryBudget(mac(16));
    expect(estimateModelFit({ weightsBytes: 5.2 * GB }, budget)).toBeUndefined();
    expect(estimateModelFit({ weightsBytes: 14 * GB }, budget)).toMatchObject({
      verdict: "too-big",
    });
    expect(
      estimateModelFit({ weightsBytes: 5.2 * GB, kvCacheBytesPerToken: qwen3_8b }, budget),
    ).toBeUndefined();
  });
});

describe("servedModelFit", () => {
  const model = {
    id: "qwen3-coder:30b",
    sizeBytes: 19 * GB,
    kvCacheBytesPerToken: qwen3Coder30b,
    trainedContextWindow: 262_144,
  };

  it("shows nothing for a model whose size the server doesn't report", () => {
    expect(servedModelFit({ id: "m" }, "Ollama", mac(64))).toBeUndefined();
  });

  it("counts the context the server serves", () => {
    expect(
      servedModelFit({ ...model, servedContextWindow: 8192 }, "vLLM", mac(32))?.contextTokens,
    ).toBe(8192);
  });

  it("gives an Ollama model without num_ctx Ollama's default, capped at what it was trained for", () => {
    expect(servedModelFit(model, "Ollama", mac(36))?.contextTokens).toBe(32_768);
    expect(servedModelFit(model, "Ollama", mac(128))?.contextTokens).toBe(262_144);
    expect(
      servedModelFit({ ...model, trainedContextWindow: 40_960 }, "Ollama", mac(128))?.contextTokens,
    ).toBe(40_960);
  });

  it("counts sliding-window layers at their window, so Gemma 3 27B fits a 64 GB Mac", () => {
    // gemma3:27b as Ollama lists it: 62 layers, 16 KV heads of 128, 10 of them global and the
    // rest keeping a 1024-token window. Counting all 62 at Ollama's 128K would need ~78 GiB.
    const perLayer = 16 * 256 * 2;
    const gemma3 = {
      id: "gemma3:27b",
      sizeBytes: 17_396_936_869,
      trainedContextWindow: 131_072,
      kvCacheBytesPerToken: 10 * perLayer,
      kvCacheWindowBytes: 52 * perLayer * 1024,
    };
    const estimate = servedModelFit(gemma3, "Ollama", mac(64));
    expect(estimate?.contextTokens).toBe(131_072);
    expect(estimate?.neededBytes).toBe(
      17_396_936_869 + GIB + 10 * perLayer * 131_072 + 52 * perLayer * 1024,
    );
    expect(estimate?.verdict).toBe("fits");
  });

  it("judges another engine's model without a served window by its weights alone", () => {
    expect(servedModelFit(model, "LM Studio", mac(64))).toBeUndefined();
    expect(servedModelFit(model, "LM Studio", mac(16))?.verdict).toBe("too-big");
  });
});
