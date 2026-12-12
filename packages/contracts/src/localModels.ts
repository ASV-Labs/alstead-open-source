import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Local models: scan this computer, rate open models for it, install one through Ollama, and
 * check that it can do agent work (tool calls) before an agent depends on it.
 * Everything runs on the machine Haven runs on; the only network traffic is a model download
 * the user starts.
 */

/** fits: runs fully in GPU or unified memory. tight: spills into system RAM, slower. too_big: won't run. */
export const LocalModelFit = Schema.Literals(["fits", "tight", "too_big"]);
export type LocalModelFit = typeof LocalModelFit.Type;

export const LocalModelEntry = Schema.Struct({
  /** Ollama pull tag, e.g. "qwen3.6:35b". */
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

export const LocalModelsScanResult = Schema.Struct({
  scannedAt: NonNegativeInt,
  hardware: LocalModelsHardware,
  ollama: Schema.Struct({
    status: LocalModelsEngineStatus,
    version: Schema.NullOr(Schema.String),
    installed: Schema.Array(Schema.Struct({ name: Schema.String, sizeBytes: NonNegativeInt })),
  }),
  lmStudio: Schema.Struct({ status: LocalModelsEngineStatus }),
  models: Schema.Array(LocalModelEntry),
  recommendedTag: Schema.NullOr(Schema.String),
});
export type LocalModelsScanResult = typeof LocalModelsScanResult.Type;

export const LocalModelTagInput = Schema.Struct({
  tag: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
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
