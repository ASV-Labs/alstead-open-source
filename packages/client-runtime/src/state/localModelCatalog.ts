import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  CATALOG_CONTEXT_TOKENS,
  type AbliteratedModelProvenance,
  type ComputerHardware,
  estimateTokensPerSecond,
  type LocalModelCatalogKind,
  type LocalModelTierRecommendation,
  type ModelFitEstimate,
  suggestUnifiedLocalModels,
  type TokenThroughputEstimate,
  UNIFIED_LOCAL_MODEL_CATALOG,
  type UnifiedLocalModelEntry,
  type UnifiedLocalModelSuggestion,
} from "@alstead/contracts";

export {
  ABLITERATED_ACCURACY_DISCLAIMER,
  CATALOG_CONTEXT_TOKENS,
  estimateTokensPerSecond,
  suggestUnifiedLocalModels,
  UNIFIED_LOCAL_MODEL_CATALOG,
  type TokenThroughputEstimate,
  type UnifiedLocalModelEntry,
  type UnifiedLocalModelSuggestion,
};

export interface CatalogModel {
  /** The Ollama pull tag, such as `qwen4:35b-a3b` or `qwen3-coder:30b`. */
  readonly tag: string;
  readonly name: string;
  readonly note: string;
  /** As ollama.com / Hugging Face shows it, rounded. */
  readonly downloadBytes: number;
  readonly contextWindow: number;
  readonly kvCacheBytesPerToken: number | undefined;
  readonly kvCacheWindowBytes: number;
  readonly maker: string;
  readonly goodFor: ReadonlyArray<string>;
  readonly toolCalling: boolean;
  readonly vision: boolean;
  readonly catalogKind: LocalModelCatalogKind;
  readonly tierRecommendation?: LocalModelTierRecommendation;
  readonly provenance?: AbliteratedModelProvenance;
  readonly activeParamsB?: number;
  readonly totalParamsB?: number;
}

function toCatalogModel(entry: UnifiedLocalModelEntry): CatalogModel {
  return {
    tag: entry.tag,
    name: entry.name,
    note: entry.summary,
    downloadBytes: entry.downloadBytes,
    contextWindow: entry.contextTokens,
    kvCacheBytesPerToken: entry.kvCacheBytesPerToken,
    kvCacheWindowBytes: entry.kvCacheWindowBytes,
    maker: entry.maker,
    goodFor: entry.goodFor,
    toolCalling: entry.toolCalling,
    vision: entry.vision,
    catalogKind: entry.catalogKind,
    ...(entry.tierRecommendation !== undefined
      ? { tierRecommendation: entry.tierRecommendation }
      : {}),
    ...(entry.provenance !== undefined ? { provenance: entry.provenance } : {}),
    ...(entry.activeParamsB !== undefined ? { activeParamsB: entry.activeParamsB } : {}),
    ...(entry.totalParamsB !== undefined ? { totalParamsB: entry.totalParamsB } : {}),
  };
}

export const LOCAL_MODEL_CATALOG: ReadonlyArray<CatalogModel> =
  UNIFIED_LOCAL_MODEL_CATALOG.map(toCatalogModel);

export interface LocalModelSuggestion {
  readonly model: CatalogModel;
  readonly estimate: ModelFitEstimate;
  readonly estimatedTokPerSec: TokenThroughputEstimate | null;
}

/**
 * Catalog models that fit this computer at the catalog's context, best fit first: the largest
 * that fits, then the ones that are tight, smallest first. Models too big are left out.
 * Delegates to `@alstead/contracts` `suggestUnifiedLocalModels` as the single source of truth.
 */
export function suggestLocalModels(
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus">,
  limit = 4,
  options?: { readonly includeAbliterated?: boolean },
): ReadonlyArray<LocalModelSuggestion> {
  return suggestUnifiedLocalModels(hardware, limit, options).map(
    ({ model, estimate, estimatedTokPerSec }) => ({
      model: toCatalogModel(model),
      estimate,
      estimatedTokPerSec,
    }),
  );
}
