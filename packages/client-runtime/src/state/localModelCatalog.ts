import {
  type ComputerHardware,
  estimateModelFit,
  kvCacheBytesPerToken,
  type ModelFitEstimate,
  modelMemoryBudget,
} from "@t3tools/contracts";

import catalog from "./localModelCatalog.json" with { type: "json" };

/**
 * The context the catalog states memory for: room for an agent's instructions, its tools and the
 * files it reads. A model trained for less is counted at what it was trained for.
 */
export const CATALOG_CONTEXT_TOKENS = 32_768;

export interface CatalogModel {
  /** The Ollama tag to pull, such as `qwen3-coder:30b`. */
  readonly tag: string;
  readonly name: string;
  readonly note: string;
  /** As ollama.com shows it, rounded there. */
  readonly downloadBytes: number;
  readonly contextWindow: number;
  readonly kvCacheBytesPerToken: number | undefined;
  readonly kvCacheWindowBytes: number;
}

export const LOCAL_MODEL_CATALOG: ReadonlyArray<CatalogModel> = catalog.models.map((entry) => {
  const { kvLayers, kvHeads, keyLength, valueLength } = entry.attention;
  // Sliding-window layers keep only their window, whatever the context.
  const sliding = {
    layers: "slidingLayers" in entry.attention ? entry.attention.slidingLayers : 0,
    window: "slidingWindow" in entry.attention ? entry.attention.slidingWindow : 0,
  };
  return {
    tag: entry.tag,
    name: entry.name,
    note: entry.note,
    downloadBytes: entry.downloadBytes,
    contextWindow: entry.contextWindow,
    kvCacheBytesPerToken: kvCacheBytesPerToken({
      layers: kvLayers - sliding.layers,
      kvHeads,
      keyLength,
      valueLength,
    }),
    kvCacheWindowBytes:
      sliding.layers === 0
        ? 0
        : (kvCacheBytesPerToken({ layers: sliding.layers, kvHeads, keyLength, valueLength }) ?? 0) *
          sliding.window,
  };
});

interface LocalModelSuggestion {
  readonly model: CatalogModel;
  readonly estimate: ModelFitEstimate;
}

/**
 * Catalog models that fit this computer at the catalog's context, best fit first: the largest
 * that fits, then the ones that are tight, smallest first. Models too big are left out.
 */
export function suggestLocalModels(
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus">,
  limit = 4,
): ReadonlyArray<LocalModelSuggestion> {
  const budget = modelMemoryBudget(hardware);
  const judged = LOCAL_MODEL_CATALOG.flatMap((model) => {
    const estimate = estimateModelFit(
      {
        weightsBytes: model.downloadBytes,
        kvCacheBytesPerToken: model.kvCacheBytesPerToken,
        kvCacheWindowBytes: model.kvCacheWindowBytes,
        contextTokens: Math.min(CATALOG_CONTEXT_TOKENS, model.contextWindow),
      },
      budget,
    );
    return estimate === undefined || estimate.verdict === "too-big" ? [] : [{ model, estimate }];
  });
  const fits = judged
    .filter(({ estimate }) => estimate.verdict === "fits")
    .sort((left, right) => right.estimate.neededBytes - left.estimate.neededBytes);
  const tight = judged
    .filter(({ estimate }) => estimate.verdict === "tight")
    .sort((left, right) => left.estimate.neededBytes - right.estimate.neededBytes);
  return [...fits, ...tight].slice(0, limit);
}
