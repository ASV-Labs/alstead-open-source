/**
 * Whether a local model fits the computer that runs it: its weights plus the KV cache for the
 * context window it serves, against the memory its GPU can use. Every figure here is an estimate;
 * clients say so wherever they show one.
 */
import type { ComputerHardware, InferenceServerModel } from "./inference.ts";

const GIB = 1024 ** 3;

/** Ollama and llama.cpp keep the KV cache in f16, two bytes per element, unless told otherwise. */
const KV_BYTES_PER_ELEMENT = 2;
/**
 * macOS lets the GPU wire only part of unified memory by default (Metal's
 * recommendedMaxWorkingSetSize, with `iogpu.wired_limit_mb` unset), and Ollama and llama.cpp take
 * that as the GPU's memory: two thirds on Macs with up to 32 GB, three quarters above that. Apple
 * gives 21 GB of 32 GB and 48 GB of 64 GB (https://developer.apple.com/videos/play/tech-talks/10580/);
 * the 32 GB cut-off is from the reserve worked out in
 * https://github.com/ggml-org/llama.cpp/discussions/2182 (both checked 2026-11-09). Apple doesn't
 * document the formula.
 */
const APPLE_GPU_SHARE_SMALL = 2 / 3;
const APPLE_GPU_SHARE_LARGE = 3 / 4;
const APPLE_SMALL_MEMORY_MAX_BYTES = 32 * GIB;
/**
 * The share of system memory a model can take beside the operating system and open apps: all a
 * computer without a usable GPU has, and where layers that don't fit a GPU spill to.
 */
const SYSTEM_MEMORY_SHARE = 0.8;
/** The GPU runtime's own allocations and compute buffers, beside the weights and KV cache. */
const RUNTIME_OVERHEAD_BYTES = GIB;
/** A model needing more than this share of the GPU's memory is "Tight": the estimate is too rough to promise more. */
const FITS_SHARE = 0.9;
/**
 * Ollama's context window for a model that sets no `num_ctx`, by GPU memory: 4K under 24 GiB,
 * 32K under 48 GiB, 256K from 48 GiB (https://docs.ollama.com/context-length, checked
 * 2026-11-09; since Ollama 0.15.5, which gave every computer 4K before). An
 * `OLLAMA_CONTEXT_LENGTH` set on the Ollama server overrides it, which Workshop can't see.
 */
const OLLAMA_DEFAULT_CONTEXTS: ReadonlyArray<readonly [minGpuBytes: number, tokens: number]> = [
  [48 * GIB, 262_144],
  [24 * GIB, 32_768],
  [0, 4096],
];

export type ModelFitVerdict = "fits" | "tight" | "too-big";

/** Memory a model can use on a computer. */
export interface ModelMemoryBudget {
  /** Memory the GPU can use: a share of unified memory, the cards' own memory, or for a computer without a usable GPU its system memory. */
  readonly gpuBytes: number;
  /** The most a model can take, counting what spills from the GPU to system memory. */
  readonly ceilingBytes: number;
  /** Whether `gpuBytes` is a GPU's at all; Ollama sizes its default context by it. */
  readonly hasGpu: boolean;
}

export interface ModelFitEstimate {
  readonly verdict: ModelFitVerdict;
  /** Weights, KV cache and runtime overhead; weights and overhead only when the context is unknown. */
  readonly neededBytes: number;
  /** The context the KV cache was counted for; absent when it is unknown and only weights were judged. */
  readonly contextTokens?: number;
  readonly budget: ModelMemoryBudget;
}

export function modelMemoryBudget(
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus">,
): ModelMemoryBudget {
  const total = hardware.totalMemoryBytes;
  const system = total * SYSTEM_MEMORY_SHARE;
  if (hardware.unifiedMemory) {
    const share =
      total <= APPLE_SMALL_MEMORY_MAX_BYTES ? APPLE_GPU_SHARE_SMALL : APPLE_GPU_SHARE_LARGE;
    const gpu = total * share;
    return { gpuBytes: gpu, ceilingBytes: Math.max(gpu, system), hasGpu: true };
  }
  const vram = hardware.gpus.reduce((sum, gpu) => sum + gpu.memoryBytes, 0);
  return vram > 0
    ? { gpuBytes: vram, ceilingBytes: vram + system, hasGpu: true }
    : { gpuBytes: system, ceilingBytes: system, hasGpu: false };
}

/**
 * KV cache bytes per token of context: a key and a value per KV head per attention layer. A
 * per-layer list of KV head counts (hybrid models, where most layers keep no KV cache) is summed;
 * a single count applies to every one of `layers`. Pass only the layers that attend over the whole
 * context: a sliding-window layer's cache stops at its window, which `kvCacheWindowBytes` counts.
 */
export function kvCacheBytesPerToken(layout: {
  readonly layers: number;
  readonly kvHeads: number | ReadonlyArray<number>;
  readonly keyLength: number;
  readonly valueLength: number;
}): number | undefined {
  const heads =
    typeof layout.kvHeads === "number"
      ? layout.kvHeads * layout.layers
      : layout.kvHeads.reduce((sum, count) => sum + count, 0);
  const bytes = heads * (layout.keyLength + layout.valueLength) * KV_BYTES_PER_ELEMENT;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function ollamaDefaultContextTokens(budget: ModelMemoryBudget): number {
  const gpu = budget.hasGpu ? budget.gpuBytes : 0;
  return OLLAMA_DEFAULT_CONTEXTS.find(([minimum]) => gpu >= minimum)?.[1] ?? 4096;
}

/**
 * How a model of `weightsBytes` fits `budget` at `contextTokens`. Without the KV cache's size or
 * the context, only "too-big" can be known, from the weights alone; otherwise the answer is unknown.
 */
export function estimateModelFit(
  model: {
    readonly weightsBytes: number;
    readonly kvCacheBytesPerToken?: number | undefined;
    /** What sliding-window layers keep at their full window, whatever the context. */
    readonly kvCacheWindowBytes?: number | undefined;
    readonly contextTokens?: number | undefined;
  },
  budget: ModelMemoryBudget,
): ModelFitEstimate | undefined {
  const base = model.weightsBytes + RUNTIME_OVERHEAD_BYTES;
  if (model.kvCacheBytesPerToken === undefined || model.contextTokens === undefined) {
    return base > budget.ceilingBytes
      ? { verdict: "too-big", neededBytes: base, budget }
      : undefined;
  }
  const neededBytes =
    base + model.kvCacheBytesPerToken * model.contextTokens + (model.kvCacheWindowBytes ?? 0);
  const verdict =
    neededBytes <= budget.gpuBytes * FITS_SHARE
      ? "fits"
      : neededBytes <= budget.ceilingBytes
        ? "tight"
        : "too-big";
  return { verdict, neededBytes, contextTokens: model.contextTokens, budget };
}

/**
 * How a model a server on this computer serves fits it, at the context the server serves. An
 * Ollama model without its own `num_ctx` gets Ollama's default for this computer, capped at what
 * the model was trained for. Undefined when the server doesn't report the model's size.
 */
export function servedModelFit(
  model: InferenceServerModel,
  engine: string | undefined,
  hardware: Pick<ComputerHardware, "totalMemoryBytes" | "unifiedMemory" | "gpus">,
): ModelFitEstimate | undefined {
  if (model.sizeBytes === undefined) return undefined;
  const budget = modelMemoryBudget(hardware);
  const ollamaDefault =
    engine === "Ollama"
      ? Math.min(
          ollamaDefaultContextTokens(budget),
          model.trainedContextWindow ?? Number.POSITIVE_INFINITY,
        )
      : undefined;
  return estimateModelFit(
    {
      weightsBytes: model.sizeBytes,
      kvCacheBytesPerToken: model.kvCacheBytesPerToken,
      kvCacheWindowBytes: model.kvCacheWindowBytes,
      contextTokens: model.servedContextWindow ?? ollamaDefault,
    },
    budget,
  );
}
