import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Local models: scan this computer, rate open models for it, install one through Ollama, and
 * check that it can do agent work (tool calls) before an agent depends on it.
 * Everything runs on the machine Haven runs on; the only network traffic is a model download
 * the user starts (or opt-out public trending lists when `localModelsTrendingEnabled` is true).
 */

/** fits: runs fully in GPU or unified memory. tight: spills into system RAM, slower. too_big: won't run. */
export const LocalModelFit = Schema.Literals(["fits", "tight", "too_big"]);
export type LocalModelFit = typeof LocalModelFit.Type;

export const LocalModelCatalogKind = Schema.Literals(["standard", "abliterated"]);
export type LocalModelCatalogKind = typeof LocalModelCatalogKind.Type;

export const LocalModelTask = Schema.Literals([
  "coding",
  "image_generation",
  "video_generation",
  "general",
]);
export type LocalModelTask = typeof LocalModelTask.Type;

export const LocalModelUseCaseFilter = Schema.Literals([
  "all",
  "coding",
  "image_generation",
  "video_generation",
]);
export type LocalModelUseCaseFilter = typeof LocalModelUseCaseFilter.Type;

export const LocalModelRuntime = Schema.Literals(["ollama", "diffusers"]);
export type LocalModelRuntime = typeof LocalModelRuntime.Type;

export const LocalModelTierRecommendation = Schema.Literals([
  "fast_small",
  "sweet_spot",
  "larger_smart",
]);
export type LocalModelTierRecommendation = typeof LocalModelTierRecommendation.Type;

export const AbliteratedModelProvenance = Schema.Struct({
  abliteratedBy: TrimmedNonEmptyString,
  baseModel: TrimmedNonEmptyString,
  releaseDate: Schema.optional(Schema.String),
  downloadsMonthly: Schema.optional(NonNegativeInt),
  sourceUrl: TrimmedNonEmptyString,
});
export type AbliteratedModelProvenance = typeof AbliteratedModelProvenance.Type;

export const LocalModelTokPerSecEstimate = Schema.Struct({
  min: NonNegativeInt,
  max: NonNegativeInt,
  basis: Schema.String,
});
export type LocalModelTokPerSecEstimate = typeof LocalModelTokPerSecEstimate.Type;

export const LocalModelEntry = Schema.Struct({
  /** Ollama pull tag, e.g. "qwen4:35b-a3b". */
  tag: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  maker: TrimmedNonEmptyString,
  summary: Schema.String,
  goodFor: Schema.Array(Schema.String),
  downloadBytes: NonNegativeInt,
  contextTokens: NonNegativeInt,
  toolCalling: Schema.Boolean,
  vision: Schema.Boolean,
  fit: LocalModelFit,
  installed: Schema.Boolean,
  recommended: Schema.Boolean,
  catalogKind: Schema.optional(LocalModelCatalogKind),
  tasks: Schema.optional(Schema.Array(LocalModelTask)),
  runtime: Schema.optional(LocalModelRuntime),
  sourceUrl: Schema.optional(Schema.String),
  provenance: Schema.optional(AbliteratedModelProvenance),
  tierRecommendation: Schema.optional(LocalModelTierRecommendation),
  estimatedTokPerSec: Schema.optional(Schema.NullOr(LocalModelTokPerSecEstimate)),
});
export type LocalModelEntry = typeof LocalModelEntry.Type;

export const LocalModelsHardware = Schema.Struct({
  platform: Schema.String,
  arch: Schema.String,
  cpuModel: Schema.String,
  cpuCount: NonNegativeInt,
  totalMemoryBytes: NonNegativeInt,
  /** Apple Silicon: CPU and GPU share one pool of memory. */
  unifiedMemory: Schema.Boolean,
  gpuName: Schema.NullOr(Schema.String),
  gpuMemoryBytes: Schema.NullOr(NonNegativeInt),
  freeDiskBytes: Schema.NullOr(NonNegativeInt),
  /** Memory a model can use and still run fully on the GPU. */
  modelBudgetBytes: NonNegativeInt,
});
export type LocalModelsHardware = typeof LocalModelsHardware.Type;

export const LocalModelsEngineStatus = Schema.Literals(["running", "not_running"]);

export const LocalModelsInstalledWeight = Schema.Struct({
  name: Schema.String,
  sizeBytes: NonNegativeInt,
});
export type LocalModelsInstalledWeight = typeof LocalModelsInstalledWeight.Type;

export const LocalModelsScanResult = Schema.Struct({
  scannedAt: NonNegativeInt,
  hardware: LocalModelsHardware,
  ollama: Schema.Struct({
    status: LocalModelsEngineStatus,
    installedOnDisk: Schema.optional(Schema.Boolean),
    version: Schema.NullOr(Schema.String),
    installed: Schema.Array(LocalModelsInstalledWeight),
  }),
  lmStudio: Schema.Struct({
    status: LocalModelsEngineStatus,
    installed: Schema.optional(Schema.Array(LocalModelsInstalledWeight)),
  }),
  llamaCpp: Schema.optional(
    Schema.Struct({
      status: LocalModelsEngineStatus,
      baseUrl: Schema.NullOr(Schema.String),
      installed: Schema.Array(LocalModelsInstalledWeight),
    }),
  ),
  mlx: Schema.optional(
    Schema.Struct({
      status: LocalModelsEngineStatus,
      installed: Schema.Array(LocalModelsInstalledWeight),
    }),
  ),
  models: Schema.Array(LocalModelEntry),
  recommendedTag: Schema.NullOr(Schema.String),
});
export type LocalModelsScanResult = typeof LocalModelsScanResult.Type;

export const LocalModelsSetupOllamaResult = Schema.Struct({
  status: Schema.Literals(["running", "installed", "failed"]),
  installedOnDisk: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type LocalModelsSetupOllamaResult = typeof LocalModelsSetupOllamaResult.Type;

export const LocalModelTagInput = Schema.Struct({
  tag: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type LocalModelTagInput = typeof LocalModelTagInput.Type;

export const LocalModelPullState = Schema.Struct({
  tag: Schema.String,
  status: Schema.Literals(["pulling", "done", "failed"]),
  completedBytes: NonNegativeInt,
  totalBytes: NonNegativeInt,
  message: Schema.NullOr(Schema.String),
  updatedAt: NonNegativeInt,
});
export type LocalModelPullState = typeof LocalModelPullState.Type;

export const LocalModelPullList = Schema.Struct({ pulls: Schema.Array(LocalModelPullState) });
export type LocalModelPullList = typeof LocalModelPullList.Type;

export const LocalModelsCancelPullResult = Schema.Struct({
  tag: Schema.String,
  cancelled: Schema.Boolean,
});
export type LocalModelsCancelPullResult = typeof LocalModelsCancelPullResult.Type;

export const LocalModelCheckStep = Schema.Struct({
  label: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.String,
});

export const LocalModelCheckResult = Schema.Struct({
  tag: Schema.String,
  passed: Schema.Boolean,
  tokensPerSecond: Schema.NullOr(Schema.Number),
  steps: Schema.Array(LocalModelCheckStep),
  checkedAt: NonNegativeInt,
});
export type LocalModelCheckResult = typeof LocalModelCheckResult.Type;

export const PopularTrendingModel = Schema.Struct({
  id: TrimmedNonEmptyString,
  tag: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  author: Schema.String,
  downloadsMonthly: NonNegativeInt,
  likes: NonNegativeInt,
  parameterLabel: Schema.optional(Schema.String),
  sizeBytesEstimate: Schema.optional(NonNegativeInt),
  modalityTags: Schema.Array(Schema.String),
  source: Schema.Literals(["huggingface", "ollama"]),
  url: TrimmedNonEmptyString,
  fit: Schema.optional(LocalModelFit),
  estimatedTokPerSec: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        min: NonNegativeInt,
        max: NonNegativeInt,
      }),
    ),
  ),
});
export type PopularTrendingModel = typeof PopularTrendingModel.Type;

export const LocalModelsTrendingInput = Schema.Struct({
  forceRefresh: Schema.optional(Schema.Boolean),
  task: Schema.optional(LocalModelUseCaseFilter),
  includeUncensored: Schema.optional(Schema.Boolean),
});
export type LocalModelsTrendingInput = typeof LocalModelsTrendingInput.Type;

export const LocalModelsTrendingResult = Schema.Struct({
  enabled: Schema.Boolean,
  fetchedAt: Schema.NullOr(Schema.String),
  models: Schema.Array(PopularTrendingModel),
  error: Schema.optional(Schema.String),
});
export type LocalModelsTrendingResult = typeof LocalModelsTrendingResult.Type;
