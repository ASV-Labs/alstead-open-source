import type { ComputerHardware } from "./inference.ts";
import type {
  AbliteratedModelProvenance,
  LocalModelCatalogKind,
  LocalModelEntry,
  LocalModelFit,
  LocalModelRuntime,
  LocalModelsHardware,
  LocalModelTask,
  LocalModelTierRecommendation,
  LocalModelUseCaseFilter,
  PopularTrendingModel,
} from "./localModels.ts";
import {
  estimateModelFit,
  kvCacheBytesPerToken,
  type ModelFitEstimate,
  modelMemoryBudget,
} from "./modelFit.ts";
import catalogData from "./localModelCatalogData.json" with { type: "json" };

const GB = 1_000_000_000;
const GIB = 1024 ** 3;

export const CATALOG_CONTEXT_TOKENS = 32_768;

export const ABLITERATED_ACCURACY_DISCLAIMER =
  "Changed by others to refuse fewer requests, and can be less accurate than the original." as const;

export interface CatalogAttentionLayout {
  readonly kvLayers: number;
  readonly kvHeads: number;
  readonly keyLength: number;
  readonly valueLength: number;
  readonly slidingLayers?: number;
  readonly slidingWindow?: number;
}

export interface UnifiedLocalModelEntry {
  readonly tag: string;
  readonly name: string;
  readonly maker: string;
  readonly summary: string;
  readonly goodFor: ReadonlyArray<string>;
  readonly downloadBytes: number;
  readonly contextTokens: number;
  readonly toolCalling: boolean;
  readonly vision: boolean;
  readonly activeParamsB?: number;
  readonly totalParamsB?: number;
  readonly catalogKind: LocalModelCatalogKind;
  readonly tasks: ReadonlyArray<LocalModelTask>;
  readonly runtime: LocalModelRuntime;
  readonly sourceUrl?: string;
  readonly tierRecommendation?: LocalModelTierRecommendation;
  readonly provenance?: AbliteratedModelProvenance;
  readonly attention: CatalogAttentionLayout;
  readonly kvCacheBytesPerToken: number | undefined;
  readonly kvCacheWindowBytes: number;
  readonly sources: ReadonlyArray<string>;
  readonly checked: string;
}

export interface TokenThroughputEstimate {
  readonly minTokPerSec: number;
  readonly maxTokPerSec: number;
  readonly basis: string;
}

export type HardwareForThroughputEstimate =
  | Pick<
      LocalModelsHardware,
      "totalMemoryBytes" | "unifiedMemory" | "gpuName" | "gpuMemoryBytes" | "cpuModel"
    >
  | (Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus"> & {
      readonly gpuName?: string | null;
      readonly gpuMemoryBytes?: number | null;
      readonly cpuModel?: string;
    });

function hydrateEntry(raw: (typeof catalogData.models)[number]): UnifiedLocalModelEntry {
  const { kvLayers, kvHeads, keyLength, valueLength } = raw.attention;
  const slidingLayers =
    "slidingLayers" in raw.attention && typeof raw.attention.slidingLayers === "number"
      ? raw.attention.slidingLayers
      : 0;
  const slidingWindow =
    "slidingWindow" in raw.attention && typeof raw.attention.slidingWindow === "number"
      ? raw.attention.slidingWindow
      : 0;
  return {
    tag: raw.tag,
    name: raw.name,
    maker: raw.maker,
    summary: raw.summary,
    goodFor: raw.goodFor,
    downloadBytes: raw.downloadBytes,
    contextTokens: raw.contextTokens,
    toolCalling: raw.toolCalling,
    vision: raw.vision,
    ...("activeParamsB" in raw && typeof raw.activeParamsB === "number"
      ? { activeParamsB: raw.activeParamsB }
      : {}),
    ...("totalParamsB" in raw && typeof raw.totalParamsB === "number"
      ? { totalParamsB: raw.totalParamsB }
      : {}),
    catalogKind: raw.catalogKind === "abliterated" ? "abliterated" : "standard",
    tasks:
      "tasks" in raw && Array.isArray(raw.tasks)
        ? raw.tasks.filter(
            (task): task is LocalModelTask =>
              task === "coding" ||
              task === "image_generation" ||
              task === "video_generation" ||
              task === "general",
          )
        : raw.goodFor.some((item) => item.toLowerCase().includes("cod"))
          ? ["coding", "general"]
          : ["general"],
    runtime: "runtime" in raw && raw.runtime === "diffusers" ? "diffusers" : "ollama",
    ...("sourceUrl" in raw && typeof raw.sourceUrl === "string"
      ? { sourceUrl: raw.sourceUrl }
      : raw.sources[0] !== undefined
        ? { sourceUrl: raw.sources[0] }
        : {}),
    ...("tierRecommendation" in raw &&
    (raw.tierRecommendation === "fast_small" ||
      raw.tierRecommendation === "sweet_spot" ||
      raw.tierRecommendation === "larger_smart")
      ? { tierRecommendation: raw.tierRecommendation }
      : {}),
    ...("provenance" in raw && raw.provenance !== undefined ? { provenance: raw.provenance } : {}),
    attention: raw.attention,
    kvCacheBytesPerToken: kvCacheBytesPerToken({
      layers: kvLayers - slidingLayers,
      kvHeads,
      keyLength,
      valueLength,
    }),
    kvCacheWindowBytes:
      slidingLayers === 0
        ? 0
        : (kvCacheBytesPerToken({ layers: slidingLayers, kvHeads, keyLength, valueLength }) ?? 0) *
          slidingWindow,
    sources: raw.sources,
    checked: raw.checked,
  };
}

export const UNIFIED_LOCAL_MODEL_CATALOG: ReadonlyArray<UnifiedLocalModelEntry> =
  catalogData.models.map(hydrateEntry);

export function modelBudgetBytes(hardware: {
  readonly totalMemoryBytes: number;
  readonly unifiedMemory: boolean;
  readonly gpuMemoryBytes: number | null;
}): number {
  if (hardware.unifiedMemory) {
    const share = hardware.totalMemoryBytes <= 36 * GIB ? 0.66 : 0.75;
    return Math.floor(hardware.totalMemoryBytes * share);
  }
  if (hardware.gpuMemoryBytes && hardware.gpuMemoryBytes > 0) {
    return Math.floor(hardware.gpuMemoryBytes * 0.9);
  }
  return 0;
}

export function memoryNeeded(downloadBytes: number): number {
  return Math.ceil(downloadBytes * 1.15 + 1.5 * GB);
}

export function rateFit(
  downloadBytes: number,
  hardware: Pick<LocalModelsHardware, "totalMemoryBytes" | "modelBudgetBytes">,
): LocalModelFit {
  const need = memoryNeeded(downloadBytes);
  if (hardware.modelBudgetBytes > 0 && need <= hardware.modelBudgetBytes) return "fits";
  if (need <= hardware.totalMemoryBytes * 0.8) return "tight";
  return "too_big";
}

function estimateMemoryBandwidthGbPerSec(hardware: HardwareForThroughputEstimate): {
  readonly bandwidthGbPerSec: number;
  readonly gpuBytes: number;
  readonly label: string;
} | null {
  if (hardware.unifiedMemory) {
    const labelText =
      ("gpuName" in hardware ? hardware.gpuName : undefined) ??
      ("cpuModel" in hardware ? hardware.cpuModel : undefined) ??
      "";
    const upper = labelText.toUpperCase();
    const totalGiB = hardware.totalMemoryBytes / GIB;
    let bandwidthGbPerSec = 120;
    let label = "Apple Silicon unified memory";
    if (upper.includes("ULTRA") || totalGiB >= 128) {
      bandwidthGbPerSec = 540;
      label = "Apple Silicon Ultra unified memory";
    } else if (upper.includes("MAX") || totalGiB >= 48) {
      bandwidthGbPerSec = 400;
      label = "Apple Silicon Max unified memory";
    } else if (upper.includes("PRO") || totalGiB >= 24) {
      bandwidthGbPerSec = 200;
      label = "Apple Silicon Pro unified memory";
    }
    const share = hardware.totalMemoryBytes <= 36 * GIB ? 0.66 : 0.75;
    return {
      bandwidthGbPerSec,
      gpuBytes: Math.floor(hardware.totalMemoryBytes * share),
      label,
    };
  }

  const gpus = "gpus" in hardware ? hardware.gpus : [];
  const totalVram =
    gpus.length > 0
      ? gpus.reduce((sum, gpu) => sum + gpu.memoryBytes, 0)
      : "gpuMemoryBytes" in hardware
        ? (hardware.gpuMemoryBytes ?? 0)
        : 0;
  if (totalVram <= 0) {
    return null;
  }

  const gpuName = (
    gpus[0]?.name ??
    ("gpuName" in hardware ? hardware.gpuName : undefined) ??
    ""
  ).toUpperCase();
  let bandwidthGbPerSec = 320;
  if (gpuName.includes("5090")) {
    bandwidthGbPerSec = 1790;
  } else if (gpuName.includes("4090")) {
    bandwidthGbPerSec = 1008;
  } else if (gpuName.includes("3090") || gpuName.includes("4080") || gpuName.includes("5080")) {
    bandwidthGbPerSec = 820;
  } else if (gpuName.includes("4070") || gpuName.includes("3080") || gpuName.includes("5070")) {
    bandwidthGbPerSec = 560;
  } else if (totalVram >= 24 * GIB) {
    bandwidthGbPerSec = 760;
  } else if (totalVram >= 16 * GIB) {
    bandwidthGbPerSec = 450;
  } else {
    bandwidthGbPerSec = 280;
  }

  return {
    bandwidthGbPerSec,
    gpuBytes: Math.floor(totalVram * 0.9),
    label: gpuName.length > 0 ? gpuName : "Dedicated GPU VRAM",
  };
}

/**
 * Deterministic pre-download decode throughput estimate (`tok/s`) based on active parameter weight
 * bytes vs. hardware memory bandwidth. Returns `null` when CPU-only or weights do not fit.
 */
export function estimateTokensPerSecond(
  model: Pick<UnifiedLocalModelEntry, "downloadBytes" | "activeParamsB" | "totalParamsB">,
  hardware: HardwareForThroughputEstimate,
): TokenThroughputEstimate | null {
  const bw = estimateMemoryBandwidthGbPerSec(hardware);
  if (bw === null) return null;

  const needBytes = memoryNeeded(model.downloadBytes);
  const fitsGpu = bw.gpuBytes > 0 && needBytes <= bw.gpuBytes;
  const fitsRam = needBytes <= hardware.totalMemoryBytes * 0.8;
  if (!fitsGpu && !fitsRam) {
    return null;
  }

  // MoE models read only active parameters per generated token; Q4 weights take ~0.58 bytes/param + KV overhead.
  const activeRatio =
    model.activeParamsB !== undefined && model.totalParamsB !== undefined && model.totalParamsB > 0
      ? Math.min(1, model.activeParamsB / model.totalParamsB)
      : 1;
  const activeWeightGb =
    model.activeParamsB !== undefined
      ? Math.max(0.6, model.activeParamsB * 0.58)
      : Math.max(0.6, (model.downloadBytes / GB) * activeRatio);

  const spillFactor = fitsGpu ? 1 : 0.35;
  const minTokPerSec = Math.max(
    1,
    Math.round(((bw.bandwidthGbPerSec * 0.5) / activeWeightGb) * spillFactor),
  );
  const maxTokPerSec = Math.max(
    minTokPerSec + 1,
    Math.round(((bw.bandwidthGbPerSec * 0.72) / activeWeightGb) * spillFactor),
  );

  return {
    minTokPerSec,
    maxTokPerSec,
    basis: fitsGpu
      ? `${bw.label} (~${bw.bandwidthGbPerSec} GB/s)`
      : `${bw.label} + system RAM spill`,
  };
}

function isTagInstalled(tag: string, installed: readonly string[]): boolean {
  const withLatest = tag.includes(":") ? tag : `${tag}:latest`;
  return installed.includes(tag) || installed.includes(withLatest);
}

/**
 * Rates the unified catalog for a host machine, computing fit, installed status,
 * pre-download tok/s estimates, and selecting the best standard tool-calling recommendation.
 */
export function rateUnifiedCatalog(
  hardware: LocalModelsHardware,
  installedNames: readonly string[],
  catalog: ReadonlyArray<UnifiedLocalModelEntry> = UNIFIED_LOCAL_MODEL_CATALOG,
): { models: LocalModelEntry[]; recommendedTag: string | null } {
  const rated = catalog.map((model) => {
    const fit = rateFit(model.downloadBytes, hardware);
    const isMediaGeneration =
      model.tasks.includes("image_generation") || model.tasks.includes("video_generation");
    const tokEstimate = isMediaGeneration ? null : estimateTokensPerSecond(model, hardware);
    return {
      tag: model.tag,
      name: model.name,
      maker: model.maker,
      summary: model.summary,
      goodFor: [...model.goodFor],
      downloadBytes: model.downloadBytes,
      contextTokens: model.contextTokens,
      toolCalling: model.toolCalling,
      vision: model.vision,
      fit,
      installed: isTagInstalled(model.tag, installedNames),
      catalogKind: model.catalogKind,
      tasks: [...model.tasks],
      runtime: model.runtime,
      ...(model.sourceUrl !== undefined ? { sourceUrl: model.sourceUrl } : {}),
      ...(model.provenance !== undefined ? { provenance: model.provenance } : {}),
      ...(model.tierRecommendation !== undefined
        ? { tierRecommendation: model.tierRecommendation }
        : {}),
      estimatedTokPerSec:
        tokEstimate === null
          ? null
          : {
              min: tokEstimate.minTokPerSec,
              max: tokEstimate.maxTokPerSec,
              basis: tokEstimate.basis,
            },
    };
  });

  // Standard models are always the primary default recommendation (never auto-recommending abliterated).
  const pick = rated.find(
    (model) =>
      model.catalogKind !== "abliterated" &&
      model.runtime !== "diffusers" &&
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

export function inferModelTasks(
  model: Pick<LocalModelEntry, "tasks" | "goodFor">,
): ReadonlyArray<LocalModelTask> {
  if (model.tasks && model.tasks.length > 0) {
    return model.tasks;
  }
  const hasCoding = model.goodFor.some((label) => label.toLowerCase().includes("cod"));
  return hasCoding ? ["coding", "general"] : ["general"];
}

export function modelMatchesUseCase(
  model: Pick<LocalModelEntry, "tasks" | "goodFor">,
  useCase: LocalModelUseCaseFilter,
): boolean {
  if (useCase === "all") return true;
  return inferModelTasks(model).includes(useCase);
}

export function filterModelsByUseCase(
  models: ReadonlyArray<LocalModelEntry>,
  useCase: LocalModelUseCaseFilter,
): ReadonlyArray<LocalModelEntry> {
  if (useCase === "all") return models;
  return models.filter((model) => modelMatchesUseCase(model, useCase));
}

function isCodingSpecialist(model: Pick<LocalModelEntry, "tag" | "name">): boolean {
  const lower = `${model.tag} ${model.name}`.toLowerCase();
  return (
    lower.includes("coder") ||
    lower.includes("devstral") ||
    lower.includes("qwen4") ||
    lower.includes("deepseek") ||
    lower.includes("glm-4.7")
  );
}

/**
 * Picks the best standard (non-abliterated) model for the selected use case and available disk.
 */
export function selectBestModelForUseCase(
  models: ReadonlyArray<LocalModelEntry>,
  useCase: LocalModelUseCaseFilter,
  freeDiskBytes: number | null = null,
): LocalModelEntry | null {
  const standard = filterModelsByUseCase(models, useCase).filter(
    (model) => model.catalogKind !== "abliterated",
  );
  if (standard.length === 0) return null;
  if (useCase === "all") {
    return standard.find((model) => model.recommended) ?? null;
  }

  const hasDiskRoom = (model: LocalModelEntry) =>
    model.installed || freeDiskBytes === null || freeDiskBytes > model.downloadBytes * 1.1;

  const fitting = standard.filter((model) => model.fit === "fits" && hasDiskRoom(model));
  const pool =
    fitting.length > 0
      ? fitting
      : standard.filter((model) => model.fit === "tight" && hasDiskRoom(model));
  if (pool.length === 0) return null;

  if (useCase === "coding") {
    return pool.find((model) => isCodingSpecialist(model)) ?? pool[0] ?? null;
  }
  if (useCase === "image_generation") {
    // Prefer 1-click Ollama-native image models when they fit cleanly on this machine.
    return pool.find((model) => model.runtime !== "diffusers") ?? pool[0] ?? null;
  }
  return pool[0] ?? null;
}

export function trendingMatchesUseCase(
  model: Pick<PopularTrendingModel, "modalityTags" | "name" | "tag">,
  useCase: LocalModelUseCaseFilter,
): boolean {
  if (useCase === "all") return true;
  if (model.modalityTags.includes(useCase)) return true;
  const lower = `${model.name} ${model.tag} ${model.modalityTags.join(" ")}`.toLowerCase();
  if (useCase === "coding") {
    return lower.includes("coder") || lower.includes("code") || lower.includes("devstral");
  }
  if (useCase === "image_generation") {
    return (
      lower.includes("flux") ||
      lower.includes("z-image") ||
      lower.includes("sdxl") ||
      lower.includes("text-to-image") ||
      lower.includes("image-gen")
    );
  }
  return (
    lower.includes("wan2") ||
    lower.includes("ltx-video") ||
    lower.includes("hunyuanvideo") ||
    lower.includes("cogvideo") ||
    lower.includes("text-to-video") ||
    lower.includes("video-gen")
  );
}

export interface UnifiedLocalModelSuggestion {
  readonly model: UnifiedLocalModelEntry;
  readonly estimate: ModelFitEstimate;
  readonly estimatedTokPerSec: TokenThroughputEstimate | null;
}

export function suggestUnifiedLocalModels(
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus">,
  limit = 4,
  options?: { readonly includeAbliterated?: boolean },
): ReadonlyArray<UnifiedLocalModelSuggestion> {
  const budget = modelMemoryBudget(hardware);
  const chatCandidates = UNIFIED_LOCAL_MODEL_CATALOG.filter(
    (entry) =>
      entry.runtime === "ollama" &&
      entry.toolCalling &&
      !entry.tasks.includes("image_generation") &&
      !entry.tasks.includes("video_generation"),
  );
  const candidates = options?.includeAbliterated
    ? chatCandidates
    : chatCandidates.filter((entry) => entry.catalogKind !== "abliterated");

  const judged = candidates.flatMap((model) => {
    const estimate = estimateModelFit(
      {
        weightsBytes: model.downloadBytes,
        kvCacheBytesPerToken: model.kvCacheBytesPerToken,
        kvCacheWindowBytes: model.kvCacheWindowBytes,
        contextTokens: Math.min(CATALOG_CONTEXT_TOKENS, model.contextTokens),
      },
      budget,
    );
    if (estimate === undefined || estimate.verdict === "too-big") return [];
    return [
      {
        model,
        estimate,
        estimatedTokPerSec: estimateTokensPerSecond(model, hardware),
      },
    ];
  });

  const fits = judged
    .filter(({ estimate }) => estimate.verdict === "fits")
    .sort((left, right) => right.estimate.neededBytes - left.estimate.neededBytes);
  const tight = judged
    .filter(({ estimate }) => estimate.verdict === "tight")
    .sort((left, right) => left.estimate.neededBytes - right.estimate.neededBytes);

  return [...fits, ...tight].slice(0, limit);
}
