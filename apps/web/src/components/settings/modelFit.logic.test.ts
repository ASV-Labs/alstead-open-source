import { servedModelFit } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { describeModelFit, formatDownloadSize, formatMemory } from "./modelFit.logic";

const GIB = 1024 ** 3;

describe("describeModelFit", () => {
  const model = {
    id: "qwen3-coder:30b",
    sizeBytes: 19e9,
    kvCacheBytesPerToken: 98_304,
    servedContextWindow: 32_768,
  };

  it("names the share of a Mac's memory its GPU can use", () => {
    const mac = { totalMemoryBytes: 36 * GIB, unifiedMemory: true, gpus: [] };
    const estimate = servedModelFit(model, "Ollama", mac)!;
    expect(describeModelFit(estimate, mac)).toBe(
      "Needs about 22 GB at 32K context; its GPU can use about 27 GB of its 36 GB memory. Sizes are estimates.",
    );
  });

  it("says a model that only runs by spilling from the card runs more slowly", () => {
    const pc = {
      totalMemoryBytes: 64 * GIB,
      unifiedMemory: false,
      gpus: [{ name: "NVIDIA GeForce RTX 4070", memoryBytes: 12_282 * 1024 ** 2 }],
    };
    const estimate = servedModelFit(model, "Ollama", pc)!;
    expect(estimate.verdict).toBe("tight");
    expect(describeModelFit(estimate, pc)).toContain(
      "its graphics memory is 12 GB; the rest would run from system memory, more slowly",
    );
  });

  it("judges by weights alone when the served context is unknown", () => {
    const small = { totalMemoryBytes: 16 * GIB, unifiedMemory: true, gpus: [] };
    const estimate = servedModelFit({ ...model, servedContextWindow: undefined }, "vLLM", small)!;
    expect(describeModelFit(estimate, small)).toMatch(/^Its weights alone need about 19 GB;/);
  });
});

describe("sizes", () => {
  it("shows downloads as ollama.com does and memory as it is sold", () => {
    expect(formatDownloadSize(5.2e9)).toBe("5.2 GB");
    expect(formatDownloadSize(65e9)).toBe("65 GB");
    expect(formatMemory(16 * GIB)).toBe("16 GB");
  });
});
