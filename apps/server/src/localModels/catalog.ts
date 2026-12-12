import type { LocalModelEntry, LocalModelFit, LocalModelsHardware } from "@t3tools/contracts";

/**
 * Open models Workshop can recommend, best first. Tags, download sizes (default Q4 builds),
 * context windows and the tools / vision labels were checked against ollama.com's library on
 * 5 Dec 2026. The list ships with the app on purpose: nothing is fetched to rank models. When a
 * tag moves, Ollama's pull reports it and the user sees that error.
 */
type CatalogModel = Omit<LocalModelEntry, "fit" | "installed" | "recommended">;

const GB = 1_000_000_000;

export const LOCAL_MODEL_CATALOG: readonly CatalogModel[] = [
  {
    tag: "qwen3.5:122b",
    name: "Qwen 3.5 122B",
    maker: "Alibaba",
    summary: "The strongest open all-rounder here, for machines with 128 GB or more.",
    goodFor: ["Agent work", "Coding", "Long documents", "Images"],
    downloadBytes: 81 * GB,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "gpt-oss:120b",
    name: "gpt-oss 120B",
    maker: "OpenAI",
    summary: "OpenAI's large open model: careful reasoning and dependable tool calls.",
    goodFor: ["Reasoning", "Agent work", "Coding"],
    downloadBytes: 65 * GB,
    contextTokens: 128_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "qwen3.6:35b",
    name: "Qwen 3.6 35B (MoE)",
    maker: "Alibaba",
    summary: "Fast for its size because only 3B of its weights run per word. A strong agent model.",
    goodFor: ["Agent work", "Coding", "Images"],
    downloadBytes: 23 * GB,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "qwen3.8:27b",
    name: "Qwen 3.8 27B",
    maker: "Alibaba",
    summary: "The newest Qwen: well-rounded at coding, tool use and reasoning.",
    goodFor: ["Agent work", "Coding", "Reasoning", "Images"],
    downloadBytes: 18 * GB,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "qwen3-coder:30b",
    name: "Qwen3 Coder 30B (MoE)",
    maker: "Alibaba",
    summary: "Built for code: writing, fixing and explaining it across a whole repository.",
    goodFor: ["Coding", "Agent work"],
    downloadBytes: 19 * GB,
    contextTokens: 256_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "glm-4.7-flash",
    name: "GLM 4.7 Flash",
    maker: "Zhipu AI",
    summary: "A quick coding and agent model with a long memory for files.",
    goodFor: ["Coding", "Agent work"],
    downloadBytes: 19 * GB,
    contextTokens: 198_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "gemma4:26b",
    name: "Gemma 4 26B",
    maker: "Google",
    summary: "Clear writing, many languages, and it reads images.",
    goodFor: ["Writing", "Images", "Languages"],
    downloadBytes: 18 * GB,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "devstral:24b",
    name: "Devstral 24B",
    maker: "Mistral",
    summary: "Mistral's coding-agent model: edits files and runs tools well.",
    goodFor: ["Coding", "Agent work"],
    downloadBytes: 14 * GB,
    contextTokens: 128_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "gpt-oss:20b",
    name: "gpt-oss 20B",
    maker: "OpenAI",
    summary: "Good reasoning that runs on a 16 GB machine.",
    goodFor: ["Reasoning", "Agent work"],
    downloadBytes: 14 * GB,
    contextTokens: 128_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "qwen3.5:9b",
    name: "Qwen 3.5 9B",
    maker: "Alibaba",
    summary: "The best small all-rounder: fine for everyday agent jobs on a laptop.",
    goodFor: ["Agent work", "Writing", "Images"],
    downloadBytes: 6_600_000_000,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "gemma4:12b",
    name: "Gemma 4 12B",
    maker: "Google",
    summary: "A small model that writes well and reads images.",
    goodFor: ["Writing", "Images"],
    downloadBytes: 7_700_000_000,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "granite4.2:8b",
    name: "Granite 4.2 8B",
    maker: "IBM",
    summary: "Steady with business documents and answering from your files.",
    goodFor: ["Documents", "Summaries"],
    downloadBytes: 5_300_000_000,
    contextTokens: 128_000,
    toolCalling: true,
    vision: false,
  },
  {
    tag: "qwen3.5:4b",
    name: "Qwen 3.5 4B",
    maker: "Alibaba",
    summary: "Small and quick for notes, summaries and simple tool calls.",
    goodFor: ["Summaries", "Writing"],
    downloadBytes: 3_300_000_000,
    contextTokens: 256_000,
    toolCalling: true,
    vision: true,
  },
  {
    tag: "lfm3:1.7b",
    name: "LFM3 1.7B",
    maker: "Liquid AI",
    summary: "Tiny and fast; runs on an 8 GB laptop. Best for short, simple jobs.",
    goodFor: ["Summaries", "Quick answers"],
    downloadBytes: 1_100_000_000,
    contextTokens: 256_000,
    toolCalling: true,
    vision: false,
  },
];

/**
 * How much memory a model may use and still run fully on the GPU.
 * Apple Silicon shares memory between CPU and GPU, and macOS lets the GPU use about two thirds of
 * it on machines up to 36 GB and three quarters above that. A discrete GPU uses its own memory.
 * With neither, everything runs on the CPU, which is never "fits".
 */
export function modelBudgetBytes(hardware: {
  totalMemoryBytes: number;
  unifiedMemory: boolean;
  gpuMemoryBytes: number | null;
}): number {
  if (hardware.unifiedMemory) {
    const share = hardware.totalMemoryBytes <= 36 * 2 ** 30 ? 0.66 : 0.75;
    return Math.floor(hardware.totalMemoryBytes * share);
  }
  if (hardware.gpuMemoryBytes && hardware.gpuMemoryBytes > 0) {
    return Math.floor(hardware.gpuMemoryBytes * 0.9);
  }
  return 0;
}

/** Weights plus room for a working context window (about 16K tokens) and the runtime. */
export function memoryNeeded(downloadBytes: number): number {
  return Math.ceil(downloadBytes * 1.15 + 1.5 * GB);
}

export function rateFit(
  downloadBytes: number,
  hardware: Pick<LocalModelsHardware, "totalMemoryBytes" | "modelBudgetBytes">,
): LocalModelFit {
  const need = memoryNeeded(downloadBytes);
  if (hardware.modelBudgetBytes > 0 && need <= hardware.modelBudgetBytes) return "fits";
  // Spilling into system RAM works, slowly, while the OS keeps some headroom.
  if (need <= hardware.totalMemoryBytes * 0.8) return "tight";
  return "too_big";
}

/** Installed names from Ollama ("qwen3.6:35b", "gemma4:latest") match a catalog tag exactly. */
function isInstalled(tag: string, installed: readonly string[]): boolean {
  const withLatest = tag.includes(":") ? tag : `${tag}:latest`;
  return installed.includes(tag) || installed.includes(withLatest);
}

/**
 * The catalog rated for this machine. The recommendation is the first (best) model that fits
 * fully in GPU memory, can call tools (so an agent can use it) and leaves room on disk.
 */
export function rateCatalog(
  hardware: LocalModelsHardware,
  installedNames: readonly string[],
  catalog: readonly CatalogModel[] = LOCAL_MODEL_CATALOG,
): { models: LocalModelEntry[]; recommendedTag: string | null } {
  const rated = catalog.map((model) => ({
    ...model,
    fit: rateFit(model.downloadBytes, hardware),
    installed: isInstalled(model.tag, installedNames),
  }));
  const pick = rated.find(
    (model) =>
      model.fit === "fits" &&
      model.toolCalling &&
      (model.installed ||
        hardware.freeDiskBytes === null ||
        hardware.freeDiskBytes > model.downloadBytes * 1.1),
  );
  return {
    models: rated.map((model) => ({ ...model, recommended: model.tag === pick?.tag })),
    recommendedTag: pick?.tag ?? null,
  };
}
