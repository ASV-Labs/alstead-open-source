import {
  ABLITERATED_ACCURACY_DISCLAIMER,
  type LocalModelEntry,
  type LocalModelsHardware,
  UNIFIED_LOCAL_MODEL_CATALOG,
  type UnifiedLocalModelEntry,
  estimateTokensPerSecond,
  modelBudgetBytes,
  rateFit,
  rateUnifiedCatalog,
} from "@alstead/contracts";

export {
  ABLITERATED_ACCURACY_DISCLAIMER,
  UNIFIED_LOCAL_MODEL_CATALOG,
  estimateTokensPerSecond,
  modelBudgetBytes,
  rateFit,
  rateUnifiedCatalog,
  type UnifiedLocalModelEntry,
};

/**
 * Backward-compatible alias for the single consolidated local model catalog in `@alstead/contracts`.
 */
export const LOCAL_MODEL_CATALOG: ReadonlyArray<UnifiedLocalModelEntry> =
  UNIFIED_LOCAL_MODEL_CATALOG;

/**
 * Rates the consolidated catalog for this machine, computing fit, installed status,
 * pre-download tok/s estimates, and standard primary recommendation.
 */
export function rateCatalog(
  hardware: LocalModelsHardware,
  installedNames: readonly string[],
  catalog: ReadonlyArray<UnifiedLocalModelEntry> = UNIFIED_LOCAL_MODEL_CATALOG,
): { models: LocalModelEntry[]; recommendedTag: string | null } {
  return rateUnifiedCatalog(hardware, installedNames, catalog);
}
