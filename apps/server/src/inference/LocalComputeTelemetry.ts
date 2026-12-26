// @effect-diagnostics nodeBuiltinImport:off - Queries os.totalmem/os.freemem/os.arch for host Unified Memory telemetry.
/**
 * LocalComputeTelemetry — live compute & JEV routing telemetry for Workshop's LocalComputeBar.
 *
 * Aggregates:
 * - macOS Unified Memory (`os.totalmem()` + non-blocking `vm_stat` / `memory_pressure`, falling
 *   back cleanly to `os.freemem()` on other platforms)
 * - Active loaded local models via Ollama `GET /api/ps` (bounded, loopback/configured origins,
 *   no redirects)
 * - Live decode `tok/s` from `inferenceUsage.ts` (falling back to `InferenceRequestLog` 24h p50)
 * - Active `TaskRoutingPolicy`, `activeModel`, and latest immutable `RoutingReceipt` from
 *   `TaskModelRouter`
 * - Instant 1-click actions: `switchLocalModel`, `unloadModel`, `updatePolicy`, and `routeTask`.
 *
 * @module inference/LocalComputeTelemetry
 */
import * as NodeOS from "node:os";

import {
  INTEL_MAC_COMPUTE_ADVISORY,
  type ActiveLocalModelSelection,
  type AvailableLocalModel,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type ComputePlatformKind,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type LoadedLocalModel,
  type LocalComputeTelemetrySnapshot,
  type LocalModelBenchmarkEntry,
  type LocalModelBenchmarkStatus,
  type MemoryPressureLevel,
  type NvidiaGpuTelemetry,
  type RouteTaskInput,
  type RouteTaskResult,
  type RoutingReceipt,
  type SwitchLocalModelInput,
  type SwitchLocalModelResult,
  type TaskLane,
  TaskRoutingError,
  type TaskRoutingLaneModel,
  type TaskRoutingLaneModels,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
  type UnifiedMemoryTelemetry,
  type UnloadLocalModelInput,
  type UnloadLocalModelResult,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ComputerHardware from "../resourceTelemetry/ComputerHardware.ts";
import * as Settings from "../serverSettings.ts";
import * as InferenceAdmission from "./InferenceAdmission.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";
import { getRecentDecodeTokensPerSecond } from "./inferenceUsage.ts";
import {
  AUTO_DISCOVERED_OLLAMA_SERVER_ID,
  DEFAULT_LOOPBACK_OLLAMA_URL,
  discoverLoopbackOllamaServer,
  unloadLoopbackOllamaModel,
} from "./loopbackOllama.ts";
import {
  isRedirectFetchError,
  isStrictLoopbackUrl,
  parseStrictLoopbackUrl,
} from "./loopbackUrl.ts";
import * as TaskModelRouter from "./TaskModelRouter.ts";

const GIB = 1024 ** 3;
const MIB_PER_GIB = 1024;
const CMD_TIMEOUT = Duration.seconds(2);
const NVIDIA_SMI_TIMEOUT = Duration.millis(1500);
const NVIDIA_SMI_ARGS = [
  "--query-gpu=name,memory.used,memory.total,utilization.gpu",
  "--format=csv,noheader,nounits",
] as const;
const CMD_MAX_BYTES = 32 * 1024;
const IOREG_MAX_BYTES = 64 * 1024;
const OLLAMA_PS_TIMEOUT = Duration.seconds(2);
const OLLAMA_PS_MAX_BYTES = 256 * 1024;
/** Short-TTL single-flight cache for telemetry probes so polling never spawns subprocess storms. */
export const DEFAULT_TELEMETRY_CACHE_TTL_MS = 2_000;
/** Negative-cache backoff when loopback Ollama discovery fails / is unreachable. */
export const DEFAULT_LOOPBACK_NEGATIVE_CACHE_TTL_MS = 15_000;
const LEADER_ABORTED = Symbol("LocalComputeTelemetry.LEADER_ABORTED");
type SingleFlightValue<T> = T | typeof LEADER_ABORTED;
const DEFAULT_BENCHMARK_MAX_MODELS = 6;
const MIN_BENCHMARK_MAX_MODELS = 1;
const MAX_BENCHMARK_MAX_MODELS = 10;
const DEFAULT_BENCHMARK_TIMEOUT_MS = 30_000;
const BENCHMARK_MAX_STREAM_BYTES = 256 * 1024;
const BENCHMARK_PROMPT =
  "Write a concise 3-line TypeScript function named sumNumbers that sums an array of numbers.";

const BENCHMARK_CODING_PATTERN =
  /(?:^|[:\-_/@])(coder|codestral|devstral|starcoder|codegemma|codellama|code)(?:$|[:\-_/@\d])|coder|codestral|devstral/i;
const BENCHMARK_QUICK_PATTERN =
  /(?:^|[:\-_/@])(quick|fast|flash|mini|nano|haiku|instant|lite)(?:$|[:\-_/@\d])/i;
const BENCHMARK_VISION_PATTERN =
  /(?:^|[:\-_/@])(vl|vision|llava|gemma4|gemma-4|pixtral|minicpm-v|internvl|moondream)(?:$|[:\-_/@\d])/i;
const BENCHMARK_REASONING_PATTERN =
  /(?:^|[:\-_/@])(r1|qwq|o1|o3|reason|think|thinking|opus|pro)(?:$|[:\-_/@\d])|deepseek-r1/i;

const round1 = (value: number): number => Math.max(0, Number(value.toFixed(1)));

const pressureFromRatio = (used: number, total: number): MemoryPressureLevel => {
  if (total <= 0) return "normal";
  const ratio = used / total;
  if (ratio >= 0.9) return "critical";
  if (ratio >= 0.75) return "warn";
  return "normal";
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

/**
 * Parses macOS `vm_stat` stdout into `{ totalGb, usedGb, availableGb }` safely without throwing.
 * Uses Apple's standard active + wired + compressed pages as used memory (matching Activity Monitor).
 */
export function parseVmStatOutput(
  output: string,
  totalMemoryBytes: number,
): { readonly totalGb: number; readonly usedGb: number; readonly availableGb: number } | undefined {
  if (!output.trim() || !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return undefined;
  }
  const pageSizeMatch = /page size of\s+(\d+)\s+bytes/i.exec(output);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16_384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return undefined;

  const pages = (label: string): number | undefined => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`^${escaped}:\\s+(\\d+)\\.?\\s*$`, "mi").exec(output);
    return match ? Number(match[1]) : undefined;
  };

  const active = pages("Pages active");
  const wired = pages("Pages wired down");
  const compressor = pages("Pages occupied by compressor") ?? 0;
  if (active === undefined && wired === undefined) return undefined;

  const usedBytes = Math.min(
    totalMemoryBytes,
    Math.max(0, ((active ?? 0) + (wired ?? 0) + compressor) * pageSize),
  );
  const availableBytes = Math.max(0, totalMemoryBytes - usedBytes);
  return {
    totalGb: round1(totalMemoryBytes / GIB),
    usedGb: round1(usedBytes / GIB),
    availableGb: round1(availableBytes / GIB),
  };
}

/** Parses macOS `memory_pressure -Q` stdout into `"normal" | "warn" | "critical"`. */
export function parseMemoryPressureOutput(output: string): MemoryPressureLevel | undefined {
  const lower = output.toLowerCase();
  if (!lower.trim()) return undefined;
  if (lower.includes("critical")) return "critical";
  if (lower.includes("warn")) return "warn";
  const pctMatch = /free percentage:\s*(\d+)%/i.exec(output);
  if (pctMatch !== null) {
    const freePct = Number(pctMatch[1]);
    if (Number.isFinite(freePct)) {
      if (freePct <= 10) return "critical";
      if (freePct <= 25) return "warn";
      return "normal";
    }
  }
  if (lower.includes("normal")) return "normal";
  return undefined;
}

/** Formats the Apple Silicon Metal accelerator label, including core count when detected. */
export function formatAppleSiliconAcceleratorLabel(gpuCoreCount: number | undefined): string {
  if (gpuCoreCount === undefined || !Number.isSafeInteger(gpuCoreCount) || gpuCoreCount <= 0) {
    return "Apple Silicon (Metal)";
  }
  return `Apple Silicon (Metal · ${gpuCoreCount} GPU ${gpuCoreCount === 1 ? "core" : "cores"})`;
}

export interface ParsedNvidiaSmi {
  readonly gpus: ReadonlyArray<NvidiaGpuTelemetry>;
  readonly primaryName: string;
  readonly acceleratorLabel: string;
  readonly vramUsedGb: number;
  readonly vramTotalGb: number;
  readonly vramAvailableGb: number;
  readonly utilizationPercent?: number;
  readonly displaySummary: string;
}

/**
 * Pure parser for `nvidia-smi --query-gpu=name,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits`.
 * Converts MiB values to GiB (1 decimal) and returns `undefined` if no valid NVIDIA GPU lines exist.
 */
export function parseNvidiaSmiOutput(stdout: string): ParsedNvidiaSmi | undefined {
  if (!stdout.trim()) return undefined;
  const gpus: Array<NvidiaGpuTelemetry> = [];
  let totalUsedMiB = 0;
  let totalVramMiB = 0;
  let totalUtil = 0;
  let utilCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    const name = parts[0] ?? "";
    const usedMiB = Number(parts[1]);
    const totalMiB = Number(parts[2]);
    const rawUtil = parts[3] !== undefined ? Number(parts[3]) : Number.NaN;
    if (!name || !Number.isFinite(usedMiB) || !Number.isFinite(totalMiB) || totalMiB <= 0) {
      continue;
    }
    const clampedUsedMiB = Math.max(0, Math.min(totalMiB, usedMiB));
    const availableMiB = Math.max(0, totalMiB - clampedUsedMiB);
    const utilizationPercent =
      Number.isFinite(rawUtil) && rawUtil >= 0 && rawUtil <= 100 ? Math.round(rawUtil) : undefined;

    gpus.push({
      name,
      vramUsedGb: round1(clampedUsedMiB / MIB_PER_GIB),
      vramTotalGb: round1(totalMiB / MIB_PER_GIB),
      vramAvailableGb: round1(availableMiB / MIB_PER_GIB),
      ...(utilizationPercent !== undefined ? { utilizationPercent } : {}),
    });
    totalUsedMiB += clampedUsedMiB;
    totalVramMiB += totalMiB;
    if (utilizationPercent !== undefined) {
      totalUtil += utilizationPercent;
      utilCount += 1;
    }
  }

  if (gpus.length === 0) return undefined;
  const primaryName = gpus[0]!.name;
  const acceleratorLabel = gpus.length > 1 ? `${primaryName} (×${gpus.length})` : primaryName;
  const vramUsedGb = round1(totalUsedMiB / MIB_PER_GIB);
  const vramTotalGb = round1(totalVramMiB / MIB_PER_GIB);
  const vramAvailableGb = round1(Math.max(0, totalVramMiB - totalUsedMiB) / MIB_PER_GIB);
  const utilizationPercent = utilCount > 0 ? Math.round(totalUtil / utilCount) : undefined;
  const displaySummary = `${acceleratorLabel} · ${vramUsedGb.toFixed(1)} / ${vramTotalGb.toFixed(1)} GB VRAM`;

  return {
    gpus,
    primaryName,
    acceleratorLabel,
    vramUsedGb,
    vramTotalGb,
    vramAvailableGb,
    ...(utilizationPercent !== undefined ? { utilizationPercent } : {}),
    displaySummary,
  };
}

/** Parses LM Studio's `GET /api/v0/models` JSON response into currently loaded (`state === "loaded"`) models. */
export function parseLmStudioLoadedModels(
  json: unknown,
  serverId: InferenceServerId,
  engine = "LM Studio",
): ReadonlyArray<LoadedLocalModel> {
  if (!isRecord(json) || !Array.isArray(json.data)) return [];
  const out: Array<LoadedLocalModel> = [];
  for (const raw of json.data) {
    if (!isRecord(raw)) continue;
    const state = typeof raw.state === "string" ? raw.state.trim().toLowerCase() : "";
    if (state !== "loaded") continue;
    const rawId = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : undefined;
    if (rawId === undefined) continue;
    const sizeBytes = nonNegativeInt(raw.size_bytes) ?? nonNegativeInt(raw.size);
    const sizeVramBytes = nonNegativeInt(raw.vram_bytes) ?? nonNegativeInt(raw.size_vram);
    out.push({
      serverId,
      modelId: rawId,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(sizeVramBytes !== undefined ? { sizeVramBytes } : {}),
      engine,
    });
  }
  return out;
}

/** Parses Ollama's `GET /api/ps` JSON response into currently resident `LoadedLocalModel[]`. */
export function parseOllamaPs(
  json: unknown,
  serverId: InferenceServerId,
  engine = "Ollama",
): ReadonlyArray<LoadedLocalModel> {
  if (!isRecord(json) || !Array.isArray(json.models)) return [];
  const out: Array<LoadedLocalModel> = [];
  for (const raw of json.models) {
    if (!isRecord(raw)) continue;
    const rawId =
      typeof raw.name === "string" && raw.name.trim() !== ""
        ? raw.name.trim()
        : typeof raw.model === "string" && raw.model.trim() !== ""
          ? raw.model.trim()
          : undefined;
    if (rawId === undefined) continue;
    const sizeBytes = nonNegativeInt(raw.size);
    const sizeVramBytes = nonNegativeInt(raw.size_vram);
    const expiresAt =
      typeof raw.expires_at === "string" && raw.expires_at.trim() !== ""
        ? raw.expires_at.trim()
        : undefined;
    out.push({
      serverId,
      modelId: rawId,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(sizeVramBytes !== undefined ? { sizeVramBytes } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      engine,
    });
  }
  return out;
}

/**
 * Strict credential-free loopback check (`127.0.0.1`, `localhost`, `::1`).
 * Enforces the hard $0 guarantee: benchmarks never send traffic to remote or paid cloud APIs,
 * never allow embedded credentials (`user:pass@`), never allow IPv4-mapped IPv6 smuggling,
 * and never allow query/hash smuggling.
 */
export function isStrictLoopbackBaseUrl(rawUrl: string): boolean {
  return isStrictLoopbackUrl(rawUrl);
}

function resolveBenchmarkChatCompletionsUrl(rawUrl: string): string | undefined {
  const url = parseStrictLoopbackUrl(rawUrl);
  if (url === null) return undefined;
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (normalizedPath === "") {
    return `${url.origin}/v1/chat/completions`;
  }
  return `${url.origin}${normalizedPath}/chat/completions`;
}

export interface BenchmarkLaneCandidate {
  readonly serverId: InferenceServerId;
  readonly modelId: string;
  readonly status: LocalModelBenchmarkStatus;
  readonly ttftMs: number | null;
  readonly tokensPerSecond: number | null;
  readonly sizeBytes?: number;
  readonly vision?: boolean;
}

function isBenchmarkCodingModel(modelId: string): boolean {
  return BENCHMARK_CODING_PATTERN.test(modelId);
}

function isBenchmarkQuickModel(modelId: string): boolean {
  return BENCHMARK_QUICK_PATTERN.test(modelId);
}

function isBenchmarkVisionModel(modelId: string, vision?: boolean): boolean {
  if (vision === true) return true;
  if (vision === false) return false;
  return BENCHMARK_VISION_PATTERN.test(modelId);
}

function isBenchmarkReasoningModel(modelId: string): boolean {
  return BENCHMARK_REASONING_PATTERN.test(modelId);
}

function effectiveModelSizeGb(modelId: string, sizeBytes?: number): number {
  if (sizeBytes !== undefined && Number.isFinite(sizeBytes) && sizeBytes > 0) {
    return sizeBytes / GIB;
  }
  return TaskModelRouter.estimateModelParamsBillions(modelId) * 0.65;
}

function scoreBenchmarkCandidateForLane(lane: TaskLane, candidate: BenchmarkLaneCandidate): number {
  const tps = candidate.tokensPerSecond ?? 0;
  const ttft = candidate.ttftMs ?? 2_000;
  const sizeGb = effectiveModelSizeGb(candidate.modelId, candidate.sizeBytes);
  const coding = isBenchmarkCodingModel(candidate.modelId);
  const reasoning = isBenchmarkReasoningModel(candidate.modelId);

  switch (lane) {
    case "vision": {
      let score = 0;
      if (candidate.vision === true) score += 50;
      score += Math.min(tps, 150) * 0.6;
      score -= Math.min(ttft, 5_000) / 100;
      score += Math.min(sizeGb, 32) * 1.5;
      return score;
    }
    case "quick": {
      // Quick lane prioritizes snappy TTFT and compact unified-RAM footprint alongside fast decode.
      // Cap decode speed contribution at 100 tok/s so a heavy 17GB+ coding MoE does not crowd out
      // a compact fast-TTFT quick model.
      let score = Math.min(tps, 100) * 1.2;
      score -= Math.min(ttft, 5_000) / 25;
      if (sizeGb <= 9) score += 75;
      else if (sizeGb <= 14) score += 20;
      else score -= sizeGb * 1.5;
      if (isBenchmarkQuickModel(candidate.modelId)) score += 35;
      if (reasoning) score -= 35;
      if (coding) score -= 25;
      return score;
    }
    case "code": {
      let score = coding ? 160 : 0;
      score += Math.min(tps, 120) * 0.9;
      if (sizeGb >= 8 && sizeGb <= 28) score += 45;
      else if (sizeGb > 28) score += 20;
      else score += sizeGb * 3;
      if (candidate.tokensPerSecond !== null && candidate.tokensPerSecond < 8) score -= 40;
      return score;
    }
    case "deep": {
      let score = Math.min(sizeGb, 80) * 3.5;
      if (reasoning) score += 110;
      if (coding) score += 15;
      score += Math.min(tps, 100) * 0.25;
      if (candidate.tokensPerSecond !== null && candidate.tokensPerSecond < 3) score -= 40;
      return score;
    }
  }
}

function compareBenchmarkCandidates(
  lane: TaskLane,
  a: BenchmarkLaneCandidate,
  b: BenchmarkLaneCandidate,
): number {
  const scoreDiff =
    scoreBenchmarkCandidateForLane(lane, b) - scoreBenchmarkCandidateForLane(lane, a);
  if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
  const tpsDiff = (b.tokensPerSecond ?? -1) - (a.tokensPerSecond ?? -1);
  if (Math.abs(tpsDiff) > 1e-6) return tpsDiff;
  const ttftDiff = (a.ttftMs ?? Number.MAX_SAFE_INTEGER) - (b.ttftMs ?? Number.MAX_SAFE_INTEGER);
  if (Math.abs(ttftDiff) > 1e-6) return ttftDiff;
  return a.modelId.localeCompare(b.modelId);
}

/**
 * Pure JEV lane auto-tuner: combines measured speed (`tok/s` & TTFT), footprint (`sizeBytes`),
 * coding specialization (`coder`/`codestral`/`devstral`/`code`), and vision capability
 * (`vision: true` / `vl`/`gemma4`/`llava`) to recommend optimal `quick`, `code`, `deep`,
 * and `vision` lane models from successful (`status: "ok"`) benchmark entries.
 */
export function computeRecommendedLaneModels(
  entries: ReadonlyArray<BenchmarkLaneCandidate>,
): TaskRoutingLaneModels {
  const okEntries = entries.filter((entry) => entry.status === "ok");
  if (okEntries.length === 0) return {};

  const toLaneModel = (candidate: BenchmarkLaneCandidate): TaskRoutingLaneModel => ({
    serverId: candidate.serverId,
    modelId: candidate.modelId,
  });

  const pickForLane = (
    lane: TaskLane,
    pool: ReadonlyArray<BenchmarkLaneCandidate>,
  ): TaskRoutingLaneModel | undefined => {
    if (pool.length === 0) return undefined;
    const ranked = [...pool].toSorted((a, b) => compareBenchmarkCandidates(lane, a, b));
    return toLaneModel(ranked[0]!);
  };

  const visionPool = okEntries.filter((entry) =>
    isBenchmarkVisionModel(entry.modelId, entry.vision),
  );

  const quick = pickForLane("quick", okEntries);
  const code = pickForLane("code", okEntries);
  const deep = pickForLane("deep", okEntries);
  const vision = pickForLane("vision", visionPool);

  return {
    ...(quick !== undefined ? { quick } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(deep !== undefined ? { deep } : {}),
    ...(vision !== undefined ? { vision } : {}),
  };
}

function primaryRecommendedLaneForEntry(
  candidate: BenchmarkLaneCandidate,
  recommended: TaskRoutingLaneModels,
): TaskLane | null {
  if (candidate.status !== "ok") return null;
  const matches = (laneModel: TaskRoutingLaneModel | undefined): boolean =>
    laneModel !== undefined &&
    laneModel.serverId === candidate.serverId &&
    laneModel.modelId === candidate.modelId;

  const won: Array<TaskLane> = [];
  if (matches(recommended.quick)) won.push("quick");
  if (matches(recommended.code)) won.push("code");
  if (matches(recommended.deep)) won.push("deep");
  if (matches(recommended.vision)) won.push("vision");
  if (won.length === 0) return null;
  if (won.length === 1) return won[0]!;

  if (won.includes("code") && isBenchmarkCodingModel(candidate.modelId)) return "code";
  if (won.includes("vision") && isBenchmarkVisionModel(candidate.modelId, candidate.vision)) {
    return "vision";
  }
  if (won.includes("deep") && isBenchmarkReasoningModel(candidate.modelId)) return "deep";
  if (won.includes("quick") && effectiveModelSizeGb(candidate.modelId, candidate.sizeBytes) <= 8) {
    return "quick";
  }
  return won[0]!;
}

interface SingleBenchmarkAttempt {
  readonly status: "ok" | "error";
  readonly ttftMs: number | null;
  readonly tokensPerSecond: number | null;
  readonly totalMs: number;
  readonly outputTokens: number;
  readonly error?: string;
}

async function runStreamingChatBenchmark(input: {
  readonly url: string;
  readonly modelId: string;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
}): Promise<SingleBenchmarkAttempt> {
  const startedMs = input.nowMs();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await input.fetchImpl(input.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      redirect: "error",
      signal: input.signal,
      body: JSON.stringify({
        model: input.modelId,
        messages: [{ role: "user", content: BENCHMARK_PROMPT }],
        stream: true,
        max_tokens: 48,
        temperature: 0,
        reasoning_effort: "none",
        stream_options: { include_usage: true },
      }),
    });

    if (response.status >= 300 && response.status < 400) {
      return {
        status: "error",
        ttftMs: null,
        tokensPerSecond: null,
        totalMs: round1(Math.max(0, input.nowMs() - startedMs)),
        outputTokens: 0,
        error: `Refused HTTP ${response.status} redirect; benchmark only permits direct loopback responses.`,
      };
    }

    if (!response.ok) {
      return {
        status: "error",
        ttftMs: null,
        tokensPerSecond: null,
        totalMs: round1(Math.max(0, input.nowMs() - startedMs)),
        outputTokens: 0,
        error: `Local server returned HTTP ${response.status}.`,
      };
    }

    let firstContentMs: number | null = null;
    let lastContentMs: number | null = null;
    let contentChunks = 0;
    let contentChars = 0;
    let usageCompletionTokens = 0;
    let nativeTokensPerSecond: number | null = null;

    const processParsedChunk = (parsed: unknown): void => {
      if (!isRecord(parsed)) return;
      // Native Ollama timings (eval_count / eval_duration in nanoseconds)
      const evalCount = nonNegativeInt(parsed.eval_count);
      const evalDurationNs =
        typeof parsed.eval_duration === "number" &&
        Number.isFinite(parsed.eval_duration) &&
        parsed.eval_duration > 0
          ? parsed.eval_duration
          : undefined;
      if (evalCount !== undefined && evalCount > usageCompletionTokens) {
        usageCompletionTokens = evalCount;
      }
      if (evalCount !== undefined && evalCount > 0 && evalDurationNs !== undefined) {
        const computed = round1(evalCount / (evalDurationNs / 1e9));
        if (computed > 0) nativeTokensPerSecond = computed;
      }
      // Native llama.cpp timings (`timings.predicted_per_second`)
      if (isRecord(parsed.timings)) {
        const predictedTps =
          typeof parsed.timings.predicted_per_second === "number" &&
          Number.isFinite(parsed.timings.predicted_per_second) &&
          parsed.timings.predicted_per_second > 0
            ? round1(parsed.timings.predicted_per_second)
            : undefined;
        if (predictedTps !== undefined) nativeTokensPerSecond = predictedTps;
        const predictedN = nonNegativeInt(parsed.timings.predicted_n);
        if (predictedN !== undefined && predictedN > usageCompletionTokens) {
          usageCompletionTokens = predictedN;
        }
      }
      if (isRecord(parsed.usage)) {
        const comp = nonNegativeInt(parsed.usage.completion_tokens);
        if (comp !== undefined && comp > usageCompletionTokens) {
          usageCompletionTokens = comp;
        }
      }
      if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) return;
      const firstChoice = parsed.choices[0];
      if (!isRecord(firstChoice)) return;

      let text = "";
      if (isRecord(firstChoice.delta)) {
        if (typeof firstChoice.delta.content === "string" && firstChoice.delta.content.length > 0) {
          text = firstChoice.delta.content;
        } else if (
          typeof firstChoice.delta.reasoning === "string" &&
          firstChoice.delta.reasoning.length > 0
        ) {
          text = firstChoice.delta.reasoning;
        } else if (
          typeof firstChoice.delta.reasoning_content === "string" &&
          firstChoice.delta.reasoning_content.length > 0
        ) {
          text = firstChoice.delta.reasoning_content;
        }
      } else if (isRecord(firstChoice.message)) {
        if (
          typeof firstChoice.message.content === "string" &&
          firstChoice.message.content.length > 0
        ) {
          text = firstChoice.message.content;
        } else if (
          typeof firstChoice.message.reasoning === "string" &&
          firstChoice.message.reasoning.length > 0
        ) {
          text = firstChoice.message.reasoning;
        } else if (
          typeof firstChoice.message.reasoning_content === "string" &&
          firstChoice.message.reasoning_content.length > 0
        ) {
          text = firstChoice.message.reasoning_content;
        }
      }

      if (text.length > 0) {
        const now = input.nowMs();
        if (firstContentMs === null) firstContentMs = now;
        lastContentMs = now;
        contentChunks += 1;
        contentChars += text.length;
      }
    };

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (response.body !== null && !contentType.includes("application/json")) {
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffered = "";
      let totalBytes = 0;
      let sawDone = false;

      const drainLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) return;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") {
          if (payload === "[DONE]") sawDone = true;
          return;
        }
        try {
          processParsedChunk(JSON.parse(payload));
        } catch {
          // Ignore malformed SSE JSON fragments.
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          totalBytes += value.byteLength;
          if (totalBytes > BENCHMARK_MAX_STREAM_BYTES) {
            break;
          }
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split(/\r?\n/);
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            drainLine(line);
            if (sawDone) break;
          }
          if (sawDone) break;
        }
      }
      buffered += decoder.decode();
      if (buffered.trim() !== "" && !sawDone) {
        drainLine(buffered);
      }
    } else {
      const rawText = await response.text();
      if (rawText.length <= BENCHMARK_MAX_STREAM_BYTES) {
        try {
          processParsedChunk(JSON.parse(rawText));
        } catch {
          // Non-JSON payload handled below as 0 tokens.
        }
      }
    }

    const finishedMs = input.nowMs();
    const totalMs = round1(Math.max(0, finishedMs - startedMs));
    const ttftMs = firstContentMs !== null ? round1(Math.max(0, firstContentMs - startedMs)) : null;
    const outputTokens =
      usageCompletionTokens > 0
        ? usageCompletionTokens
        : contentChunks > 0
          ? contentChunks
          : contentChars > 0
            ? Math.max(1, Math.round(contentChars / 4))
            : 0;

    if (outputTokens === 0) {
      return {
        status: "error",
        ttftMs,
        tokensPerSecond: null,
        totalMs,
        outputTokens: 0,
        error: "Model produced no output tokens during benchmark.",
      };
    }

    const hasStreamingDecodeWindow =
      firstContentMs !== null && lastContentMs !== null && lastContentMs > firstContentMs;
    const decodeWindowMs = hasStreamingDecodeWindow
      ? lastContentMs! - firstContentMs!
      : firstContentMs !== null && finishedMs > firstContentMs
        ? finishedMs - firstContentMs
        : totalMs;
    // Exclude the first token already accounted for in TTFT when measuring decode window after first content.
    const decodeTokens =
      firstContentMs !== null && decodeWindowMs !== totalMs
        ? Math.max(1, outputTokens - 1)
        : outputTokens;
    const tokensPerSecond =
      nativeTokensPerSecond !== null
        ? nativeTokensPerSecond
        : decodeWindowMs > 0
          ? round1((decodeTokens / decodeWindowMs) * 1000)
          : null;

    return {
      status: "ok",
      ttftMs,
      tokensPerSecond,
      totalMs,
      outputTokens,
    };
  } catch (err) {
    const totalMs = round1(Math.max(0, input.nowMs() - startedMs));
    if (isRedirectFetchError(err)) {
      return {
        status: "error",
        ttftMs: null,
        tokensPerSecond: null,
        totalMs,
        outputTokens: 0,
        error: "Refused HTTP redirect; benchmark only permits direct loopback responses.",
      };
    }
    const message = err instanceof Error && err.message.trim() !== "" ? err.message : String(err);
    return {
      status: "error",
      ttftMs: null,
      tokensPerSecond: null,
      totalMs,
      outputTokens: 0,
      error: message,
    };
  } finally {
    if (reader !== undefined) {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancel errors during cleanup.
      }
    }
  }
}

function collectAvailableModels(
  snapshots: ReadonlyArray<InferenceServerSnapshot>,
): ReadonlyArray<AvailableLocalModel> {
  return snapshots
    .filter((server) => server.enabled && server.status === "ready")
    .flatMap((server) =>
      server.models.map((model) => ({
        serverId: server.id,
        serverName: server.displayName,
        baseUrl: server.baseUrl,
        ...(server.engine !== undefined ? { engine: server.engine } : {}),
        modelId: model.id,
        ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
        ...(model.quantization !== undefined ? { quantization: model.quantization } : {}),
        ...(model.capabilities?.image !== undefined
          ? { vision: model.capabilities.image.supported }
          : {}),
      })),
    );
}

function resolveEngineLabel(
  memory: UnifiedMemoryTelemetry,
  snapshots: ReadonlyArray<InferenceServerSnapshot>,
  activeModel: ActiveLocalModelSelection | null,
): { readonly engine: string; readonly isLocal: boolean } {
  const readyLocal = snapshots.filter((s) => s.enabled && s.status === "ready");
  const activeServer = activeModel
    ? readyLocal.find((s) => s.id === activeModel.serverId)
    : readyLocal[0];
  const engineName = activeModel?.engine ?? activeServer?.engine;
  const hasLocal = readyLocal.length > 0;

  if (memory.platformKind === "nvidia-cuda") {
    const gpuLabel = memory.acceleratorLabel ?? "NVIDIA CUDA";
    return {
      engine: hasLocal
        ? engineName
          ? `${gpuLabel} · ${engineName}`
          : `${gpuLabel} · Local`
        : `${gpuLabel} · Cloud`,
      isLocal: hasLocal,
    };
  }
  if (memory.platformKind === "intel-mac") {
    return {
      engine: hasLocal
        ? engineName
          ? `Intel Mac (CPU) · ${engineName}`
          : "Intel Mac (CPU) · Local"
        : "Intel Mac (CPU) · Cloud",
      isLocal: hasLocal,
    };
  }
  if (memory.platformKind === "apple-silicon" || memory.unifiedMemory) {
    return {
      engine: hasLocal
        ? engineName
          ? `Apple Silicon · ${engineName}`
          : "Apple Silicon · Local"
        : "Apple Silicon · Cloud",
      isLocal: hasLocal,
    };
  }
  return {
    engine: hasLocal ? (engineName ? `Local · ${engineName}` : "Local") : "Cloud",
    isLocal: hasLocal,
  };
}

export class LocalComputeTelemetry extends Context.Service<
  LocalComputeTelemetry,
  {
    readonly getSnapshot: () => Effect.Effect<LocalComputeTelemetrySnapshot>;
    readonly getPolicy: () => Effect.Effect<TaskRoutingPolicy>;
    readonly updatePolicy: (
      patch: TaskRoutingPolicyPatch,
    ) => Effect.Effect<{ readonly policy: TaskRoutingPolicy }>;
    readonly routeTask: (input: RouteTaskInput) => Effect.Effect<RouteTaskResult, TaskRoutingError>;
    readonly recordReceipt: (receipt: RoutingReceipt) => Effect.Effect<void>;
    readonly switchLocalModel: (
      input: SwitchLocalModelInput,
    ) => Effect.Effect<SwitchLocalModelResult, TaskRoutingError>;
    readonly unloadModel: (input: UnloadLocalModelInput) => Effect.Effect<UnloadLocalModelResult>;
    readonly benchmarkLocalModels: (
      input: BenchmarkLocalModelsInput,
    ) => Effect.Effect<BenchmarkLocalModelsResult, TaskRoutingError>;
  }
>()("@alstead/server/inference/LocalComputeTelemetry") {}

export interface LocalComputeTelemetryOptions {
  readonly totalMemory?: () => number;
  readonly freeMemory?: () => number;
  readonly arch?: () => string;
  readonly nowIso?: () => string;
  readonly nowMs?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly benchmarkTimeoutMs?: number;
  /**
   * Loopback Ollama origin probed automatically during 1-click benchmark when no servers are
   * registered yet (fresh install). Strictly validated as loopback-only; set `null` to disable.
   */
  readonly defaultLoopbackOllamaUrl?: string | null;
  /** Short-TTL single-flight cache for host memory & residency probes (ms; default 2000ms, 0 disables). */
  readonly snapshotCacheTtlMs?: number;
  /** Negative-cache backoff TTL when loopback Ollama is unreachable (ms; default 15000ms, 0 disables). */
  readonly loopbackNegativeCacheTtlMs?: number;
}

export const makeWith = (options: LocalComputeTelemetryOptions = {}) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const registry = yield* InferenceServerRegistry.InferenceServerRegistry;
    const settingsService = yield* Settings.ServerSettingsService;
    const requestLog = yield* InferenceRequests.InferenceRequestLog;
    const hardware = yield* ComputerHardware.ComputerHardware;
    const router = yield* TaskModelRouter.TaskModelRouter;
    const admissionOption = yield* Effect.serviceOption(InferenceAdmission.InferenceAdmission);
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const platform = yield* HostProcess.Platform;

    const totalMemory = options.totalMemory ?? NodeOS.totalmem;
    const freeMemory = options.freeMemory ?? NodeOS.freemem;
    const arch = options.arch ?? NodeOS.arch;
    const nowIso = options.nowIso ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));
    const nowMs = options.nowMs ?? (() => performance.now());
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const benchmarkTimeoutMs = options.benchmarkTimeoutMs ?? DEFAULT_BENCHMARK_TIMEOUT_MS;
    const defaultLoopbackOllamaUrl =
      options.defaultLoopbackOllamaUrl === undefined
        ? DEFAULT_LOOPBACK_OLLAMA_URL
        : options.defaultLoopbackOllamaUrl;
    const snapshotCacheTtlMs = Math.max(
      0,
      options.snapshotCacheTtlMs ?? DEFAULT_TELEMETRY_CACHE_TTL_MS,
    );
    const loopbackNegativeCacheTtlMs = Math.max(
      0,
      options.loopbackNegativeCacheTtlMs ?? DEFAULT_LOOPBACK_NEGATIVE_CACHE_TTL_MS,
    );
    let switchReceiptSeq = 0;

    // Single-flight + short-TTL caches for subprocess memory telemetry, loaded-model residency,
    // and negative-cached unreachable loopback Ollama probes.
    const memoryCacheRef = yield* Ref.make<{
      readonly value: UnifiedMemoryTelemetry;
      readonly expiresAtMs: number;
    } | null>(null);
    const memoryInFlightRef = yield* Ref.make<Deferred.Deferred<
      SingleFlightValue<UnifiedMemoryTelemetry>
    > | null>(null);

    const loadedCacheRef = yield* Ref.make<{
      readonly key: string;
      readonly value: ReadonlyArray<LoadedLocalModel>;
      readonly expiresAtMs: number;
    } | null>(null);
    const loadedInFlightRef = yield* Ref.make<
      Map<string, Deferred.Deferred<SingleFlightValue<ReadonlyArray<LoadedLocalModel>>>>
    >(new Map());

    const loopbackDiscoveryCacheRef = yield* Ref.make<{
      readonly value: InferenceServerSnapshot | null;
      readonly expiresAtMs: number;
    } | null>(null);
    const loopbackInFlightRef = yield* Ref.make<Deferred.Deferred<
      SingleFlightValue<InferenceServerSnapshot | null>
    > | null>(null);

    const snapshotInFlightRef = yield* Ref.make<Deferred.Deferred<
      SingleFlightValue<LocalComputeTelemetrySnapshot>
    > | null>(null);

    const invalidateResidencyCaches = Effect.all(
      [Ref.set(loadedCacheRef, null), Ref.set(loopbackDiscoveryCacheRef, null)],
      { discard: true },
    );

    const runQuickCommand = (
      command: string,
      args: ReadonlyArray<string>,
      timeout: Duration.Input = CMD_TIMEOUT,
      maxOutputBytes: number = CMD_MAX_BYTES,
    ) =>
      processRunner
        .run({
          command,
          args,
          timeout,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : "")),
          Effect.orElseSucceed(() => ""),
        );

    // Probe Apple Silicon Metal GPU core count once per server process (zero per-poll overhead).
    const readAppleMetalGpuCoreCountOnce = yield* Effect.cached(
      Effect.gen(function* () {
        if (platform !== "darwin" || arch() !== "arm64") {
          return undefined;
        }
        const ioregOut = yield* runQuickCommand(
          ComputerHardware.APPLE_METAL_IOREG_PATH,
          ComputerHardware.APPLE_METAL_IOREG_ARGS,
          CMD_TIMEOUT,
          IOREG_MAX_BYTES,
        );
        return ComputerHardware.readAppleMetalGpuCoreCount(ioregOut);
      }),
    );

    const readUnifiedMemoryUncached = (): Effect.Effect<UnifiedMemoryTelemetry> =>
      Effect.gen(function* () {
        const hw = yield* hardware.read.pipe(Effect.option);
        const currentArch = arch();
        const isAppleSilicon = platform === "darwin" && currentArch === "arm64";
        const isIntelMac = platform === "darwin" && currentArch === "x64";

        const totalBytes = Math.max(
          0,
          Math.floor(
            Option.isSome(hw) && hw.value.totalMemoryBytes > 0
              ? hw.value.totalMemoryBytes
              : totalMemory(),
          ),
        );
        const unifiedMemory = isIntelMac
          ? false
          : Option.isSome(hw)
            ? hw.value.unifiedMemory
            : isAppleSilicon;
        const chip = Option.isSome(hw) ? hw.value.chip : undefined;

        if (platform === "darwin") {
          const [vmStatOut, pressureOut, metalGpuCoreCount] = yield* Effect.all(
            [
              runQuickCommand("/usr/bin/vm_stat", []),
              runQuickCommand("/usr/bin/memory_pressure", ["-Q"]),
              isAppleSilicon ? readAppleMetalGpuCoreCountOnce : Effect.undefined,
            ],
            { concurrency: "unbounded" },
          );
          const parsedVm = parseVmStatOutput(vmStatOut, totalBytes);
          const pressure = parseMemoryPressureOutput(pressureOut);
          const platformKind: ComputePlatformKind = isAppleSilicon
            ? "apple-silicon"
            : isIntelMac
              ? "intel-mac"
              : "cpu-only";
          const acceleratorLabel = isAppleSilicon
            ? formatAppleSiliconAcceleratorLabel(metalGpuCoreCount)
            : isIntelMac
              ? "Intel Mac (CPU)"
              : "macOS (CPU)";
          const memoryLabel = isAppleSilicon && unifiedMemory ? "Unified RAM" : "System RAM";
          const advisory = isIntelMac ? INTEL_MAC_COMPUTE_ADVISORY : undefined;

          if (parsedVm !== undefined) {
            return {
              ...parsedVm,
              unifiedMemory,
              ...(chip !== undefined ? { chip } : {}),
              ...(pressure !== undefined
                ? { pressure }
                : { pressure: pressureFromRatio(parsedVm.usedGb, parsedVm.totalGb) }),
              platformKind,
              acceleratorLabel,
              memoryLabel,
              ...(advisory !== undefined ? { advisory } : {}),
            };
          }

          const freeBytes = Math.min(totalBytes, Math.max(0, Math.floor(freeMemory())));
          const usedBytes = Math.max(0, totalBytes - freeBytes);
          const totalGb = round1(totalBytes / GIB);
          const usedGb = round1(usedBytes / GIB);
          return {
            totalGb,
            usedGb,
            availableGb: round1(freeBytes / GIB),
            unifiedMemory,
            ...(chip !== undefined ? { chip } : {}),
            pressure: pressure ?? pressureFromRatio(usedGb, totalGb),
            platformKind,
            acceleratorLabel,
            memoryLabel,
            ...(advisory !== undefined ? { advisory } : {}),
          };
        }

        const freeBytes = Math.min(totalBytes, Math.max(0, Math.floor(freeMemory())));
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const totalGb = round1(totalBytes / GIB);
        const usedGb = round1(usedBytes / GIB);
        const availableGb = round1(freeBytes / GIB);

        if (platform === "win32" || platform === "linux") {
          const nvidiaOut = yield* runQuickCommand(
            "nvidia-smi",
            NVIDIA_SMI_ARGS,
            NVIDIA_SMI_TIMEOUT,
          );
          const parsedNvidia = parseNvidiaSmiOutput(nvidiaOut);
          if (parsedNvidia !== undefined) {
            return {
              totalGb,
              usedGb,
              availableGb,
              unifiedMemory: false,
              ...(chip !== undefined ? { chip } : {}),
              pressure: pressureFromRatio(parsedNvidia.vramUsedGb, parsedNvidia.vramTotalGb),
              platformKind: "nvidia-cuda",
              acceleratorLabel: parsedNvidia.acceleratorLabel,
              memoryLabel: "VRAM",
              vramUsedGb: parsedNvidia.vramUsedGb,
              vramTotalGb: parsedNvidia.vramTotalGb,
              ...(parsedNvidia.utilizationPercent !== undefined
                ? { gpuUtilizationPercent: parsedNvidia.utilizationPercent }
                : {}),
              gpus: [...parsedNvidia.gpus],
            };
          }
        }

        return {
          totalGb,
          usedGb,
          availableGb,
          unifiedMemory,
          ...(chip !== undefined ? { chip } : {}),
          pressure: pressureFromRatio(usedGb, totalGb),
          platformKind: "cpu-only",
          acceleratorLabel:
            platform === "win32"
              ? "Windows (CPU)"
              : platform === "linux"
                ? "Linux (CPU)"
                : "Host (CPU)",
          memoryLabel: "System RAM",
        };
      });

    /** Single-flight + short-TTL cached host memory probe to prevent vm_stat/memory_pressure storms. */
    const readUnifiedMemory = (): Effect.Effect<UnifiedMemoryTelemetry> =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const now = nowMs();
          if (snapshotCacheTtlMs > 0) {
            const cached = yield* Ref.get(memoryCacheRef);
            if (cached !== null && now < cached.expiresAtMs) {
              return cached.value;
            }
          }
          const singleFlightOutcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const created = yield* Deferred.make<SingleFlightValue<UnifiedMemoryTelemetry>>();
              const leaderOrExisting = yield* Ref.modify(
                memoryInFlightRef,
                (
                  existing,
                ): readonly [
                  {
                    readonly isLeader: boolean;
                    readonly deferred: Deferred.Deferred<SingleFlightValue<UnifiedMemoryTelemetry>>;
                  },
                  Deferred.Deferred<SingleFlightValue<UnifiedMemoryTelemetry>> | null,
                ] =>
                  existing !== null
                    ? [{ isLeader: false, deferred: existing }, existing]
                    : [{ isLeader: true, deferred: created }, created],
              );
              if (!leaderOrExisting.isLeader) {
                return yield* restore(Deferred.await(leaderOrExisting.deferred));
              }
              return yield* restore(readUnifiedMemoryUncached()).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    yield* Ref.update(memoryInFlightRef, (current) =>
                      current === created ? null : current,
                    );
                    if (Exit.isSuccess(exit)) {
                      if (snapshotCacheTtlMs > 0) {
                        yield* Ref.set(memoryCacheRef, {
                          value: exit.value,
                          expiresAtMs: nowMs() + snapshotCacheTtlMs,
                        });
                      }
                      yield* Deferred.succeed(created, exit.value);
                    } else if (Exit.hasInterrupts(exit)) {
                      yield* Deferred.succeed(created, LEADER_ABORTED);
                    } else {
                      yield* Deferred.done(created, exit);
                    }
                  }),
                ),
              );
            }),
          );
          if (singleFlightOutcome !== LEADER_ABORTED) {
            return singleFlightOutcome;
          }
          continue;
        }
        return yield* readUnifiedMemoryUncached();
      });

    const queryLoadedModelsUncached = (
      snapshots: ReadonlyArray<InferenceServerSnapshot>,
    ): Effect.Effect<ReadonlyArray<LoadedLocalModel>> =>
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings.pipe(Effect.option);
        const candidates = snapshots.filter(
          (server) =>
            server.enabled &&
            server.status === "ready" &&
            (server.engine === undefined ||
              server.engine === "Ollama" ||
              server.engine === "LM Studio"),
        );
        if (candidates.length === 0) return [];

        const perServer = yield* Effect.forEach(
          candidates,
          (server) => {
            const config = Option.isSome(settings)
              ? settings.value.inferenceServers[server.id]
              : undefined;
            const parsed = InferenceServerRegistry.parseBaseUrl(config?.baseUrl ?? server.baseUrl);
            if ("error" in parsed || !parsed.atRoot) {
              return Effect.succeed<ReadonlyArray<LoadedLocalModel>>([]);
            }
            const apiKey = config?.apiKey.trim() ?? "";
            if (server.engine === "LM Studio") {
              return InferenceServerRegistry.probeRequest(
                client,
                HttpClientRequest.get(`${parsed.origin}/api/v0/models`),
                apiKey,
                OLLAMA_PS_TIMEOUT,
                OLLAMA_PS_MAX_BYTES,
              ).pipe(
                Effect.map((fetched) =>
                  parseLmStudioLoadedModels(
                    InferenceServerRegistry.jsonOf(fetched),
                    server.id,
                    server.engine ?? "LM Studio",
                  ),
                ),
              );
            }
            return InferenceServerRegistry.probeRequest(
              client,
              HttpClientRequest.get(`${parsed.origin}/api/ps`),
              apiKey,
              OLLAMA_PS_TIMEOUT,
              OLLAMA_PS_MAX_BYTES,
            ).pipe(
              Effect.map((fetched) =>
                parseOllamaPs(
                  InferenceServerRegistry.jsonOf(fetched),
                  server.id,
                  server.engine ?? "Ollama",
                ),
              ),
            );
          },
          { concurrency: 4 },
        );
        return perServer.flat();
      });

    const queryLoadedModels = (
      snapshots: ReadonlyArray<InferenceServerSnapshot>,
    ): Effect.Effect<ReadonlyArray<LoadedLocalModel>> =>
      Effect.gen(function* () {
        const key = snapshots
          .filter((s) => s.enabled && s.status === "ready")
          .map((s) => `${s.id}:${s.engine ?? ""}:${s.baseUrl}`)
          .join("|");
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const now = nowMs();
          if (snapshotCacheTtlMs > 0) {
            const cached = yield* Ref.get(loadedCacheRef);
            if (cached !== null && cached.key === key && now < cached.expiresAtMs) {
              return cached.value;
            }
          }
          const singleFlightOutcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const created =
                yield* Deferred.make<SingleFlightValue<ReadonlyArray<LoadedLocalModel>>>();
              type LoadedLeader = {
                readonly isLeader: boolean;
                readonly deferred: Deferred.Deferred<
                  SingleFlightValue<ReadonlyArray<LoadedLocalModel>>
                >;
              };
              const leaderOrExisting = yield* Ref.modify(
                loadedInFlightRef,
                (
                  all,
                ): readonly [
                  LoadedLeader,
                  Map<
                    string,
                    Deferred.Deferred<SingleFlightValue<ReadonlyArray<LoadedLocalModel>>>
                  >,
                ] => {
                  const existing = all.get(key);
                  if (existing !== undefined) {
                    return [{ isLeader: false, deferred: existing }, all];
                  }
                  return [{ isLeader: true, deferred: created }, new Map(all).set(key, created)];
                },
              );
              if (!leaderOrExisting.isLeader) {
                return yield* restore(Deferred.await(leaderOrExisting.deferred));
              }
              return yield* restore(queryLoadedModelsUncached(snapshots)).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    yield* Ref.update(loadedInFlightRef, (all) => {
                      if (all.get(key) !== created) return all;
                      const next = new Map(all);
                      next.delete(key);
                      return next;
                    });
                    if (Exit.isSuccess(exit)) {
                      if (snapshotCacheTtlMs > 0) {
                        yield* Ref.set(loadedCacheRef, {
                          key,
                          value: exit.value,
                          expiresAtMs: nowMs() + snapshotCacheTtlMs,
                        });
                      }
                      yield* Deferred.succeed(created, exit.value);
                    } else if (Exit.hasInterrupts(exit)) {
                      yield* Deferred.succeed(created, LEADER_ABORTED);
                    } else {
                      yield* Deferred.done(created, exit);
                    }
                  }),
                ),
              );
            }),
          );
          if (singleFlightOutcome !== LEADER_ABORTED) {
            return singleFlightOutcome;
          }
          continue;
        }
        return yield* queryLoadedModelsUncached(snapshots);
      });

    const readTokensPerSecond = (
      activeModel: ActiveLocalModelSelection | null,
    ): Effect.Effect<number | null> =>
      Effect.gen(function* () {
        const live = getRecentDecodeTokensPerSecond(
          activeModel ? { serverId: activeModel.serverId, model: activeModel.modelId } : undefined,
        );
        if (live !== null) return live;

        const summary = yield* requestLog.summarize("24h").pipe(Effect.orElseSucceed(() => null));
        if (summary === null || summary.rows.length === 0) return null;

        const exact = activeModel
          ? summary.rows.find(
              (row) =>
                row.serverId === activeModel.serverId &&
                row.model === activeModel.modelId &&
                row.decodeTokensPerSecond.p50 !== null,
            )
          : undefined;
        const fallbackRow =
          exact ?? summary.rows.find((row) => row.decodeTokensPerSecond.p50 !== null);
        const p50 = fallbackRow?.decodeTokensPerSecond.p50 ?? null;
        return p50 !== null && Number.isFinite(p50) && p50 > 0 ? round1(p50) : null;
      });

    const discoverLoopbackCached = (): Effect.Effect<InferenceServerSnapshot | null> =>
      Effect.gen(function* () {
        if (defaultLoopbackOllamaUrl === null) return null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const now = nowMs();
          const cached = yield* Ref.get(loopbackDiscoveryCacheRef);
          if (cached !== null && now < cached.expiresAtMs) {
            return cached.value;
          }
          const singleFlightOutcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const created =
                yield* Deferred.make<SingleFlightValue<InferenceServerSnapshot | null>>();
              const leaderOrExisting = yield* Ref.modify(
                loopbackInFlightRef,
                (
                  existing,
                ): readonly [
                  {
                    readonly isLeader: boolean;
                    readonly deferred: Deferred.Deferred<
                      SingleFlightValue<InferenceServerSnapshot | null>
                    >;
                  },
                  Deferred.Deferred<SingleFlightValue<InferenceServerSnapshot | null>> | null,
                ] =>
                  existing !== null
                    ? [{ isLeader: false, deferred: existing }, existing]
                    : [{ isLeader: true, deferred: created }, created],
              );
              if (!leaderOrExisting.isLeader) {
                return yield* restore(Deferred.await(leaderOrExisting.deferred));
              }
              return yield* restore(
                Effect.promise((signal) =>
                  discoverLoopbackOllamaServer({
                    baseUrl: defaultLoopbackOllamaUrl,
                    fetchImpl,
                    nowIso,
                    signal,
                  }),
                ),
              ).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    yield* Ref.update(loopbackInFlightRef, (current) =>
                      current === created ? null : current,
                    );
                    if (Exit.isSuccess(exit)) {
                      const ttl =
                        exit.value === null ? loopbackNegativeCacheTtlMs : snapshotCacheTtlMs;
                      if (ttl > 0) {
                        yield* Ref.set(loopbackDiscoveryCacheRef, {
                          value: exit.value,
                          expiresAtMs: nowMs() + ttl,
                        });
                      }
                      yield* Deferred.succeed(created, exit.value);
                    } else if (Exit.hasInterrupts(exit)) {
                      yield* Deferred.succeed(created, LEADER_ABORTED);
                    } else {
                      yield* Deferred.done(created, exit);
                    }
                  }),
                ),
              );
            }),
          );
          if (singleFlightOutcome !== LEADER_ABORTED) {
            return singleFlightOutcome;
          }
          continue;
        }
        return yield* Effect.promise((signal) =>
          discoverLoopbackOllamaServer({
            baseUrl: defaultLoopbackOllamaUrl,
            fetchImpl,
            nowIso,
            signal,
          }),
        );
      });

    const resolveEffectiveServers = (
      snapshots: ReadonlyArray<InferenceServerSnapshot>,
    ): Effect.Effect<ReadonlyArray<InferenceServerSnapshot>> =>
      Effect.gen(function* () {
        const hasReadyServer = snapshots.some(
          (server) => server.enabled && server.status === "ready" && server.models.length > 0,
        );
        if (hasReadyServer || defaultLoopbackOllamaUrl === null) {
          return snapshots;
        }
        const discovered = yield* discoverLoopbackCached();
        if (discovered === null) {
          return snapshots;
        }
        return [...snapshots, discovered];
      });

    const computeSnapshot = (): Effect.Effect<LocalComputeTelemetrySnapshot> =>
      Effect.gen(function* () {
        const [rawSnapshots, memory, policy, latestReceipt, storedActive] = yield* Effect.all(
          [
            registry.current,
            readUnifiedMemory(),
            router.getPolicy,
            router.getLatestReceipt,
            router.getActiveModel,
          ],
          { concurrency: "unbounded" },
        );
        const snapshots = yield* resolveEffectiveServers(rawSnapshots);
        const migrated = TaskModelRouter.migrateStaleLoopbackOllamaPolicy(policy, snapshots);
        const effectivePolicy = migrated.changed
          ? yield* router.updatePolicy({ laneModels: migrated.policy.laneModels })
          : policy;
        const loadedModels = yield* queryLoadedModels(snapshots);
        const availableModels = collectAvailableModels(snapshots);

        // Derive active model: explicit selection -> currently loaded model -> first available model
        let activeModel = storedActive;
        if (activeModel !== null && activeModel.serverId === AUTO_DISCOVERED_OLLAMA_SERVER_ID) {
          const registeredLoopback = TaskModelRouter.findRegisteredLoopbackOllamaServer(snapshots);
          if (registeredLoopback !== undefined) {
            activeModel = {
              ...activeModel,
              serverId: registeredLoopback.id,
              endpoint: registeredLoopback.baseUrl,
              ...(registeredLoopback.engine !== undefined
                ? { engine: registeredLoopback.engine }
                : {}),
            };
            yield* router.setActiveModel(activeModel);
          }
        }
        if (activeModel === null && loadedModels.length > 0) {
          const loaded = loadedModels[0]!;
          const srv = snapshots.find((s) => s.id === loaded.serverId);
          activeModel = {
            serverId: loaded.serverId,
            modelId: loaded.modelId,
            endpoint: srv?.baseUrl ?? `server://${loaded.serverId}`,
            ...(srv?.engine !== undefined ? { engine: srv.engine } : {}),
          };
        } else if (activeModel === null && availableModels.length > 0) {
          const first = availableModels[0]!;
          activeModel = {
            serverId: first.serverId,
            modelId: first.modelId,
            endpoint: first.baseUrl,
            ...(first.engine !== undefined ? { engine: first.engine } : {}),
          };
        }

        const tokensPerSecond = yield* readTokensPerSecond(activeModel);
        const { engine, isLocal } = resolveEngineLabel(memory, snapshots, activeModel);

        return {
          capturedAt: nowIso(),
          engine,
          isLocal,
          memory,
          loadedModels: [...loadedModels],
          availableModels: [...availableModels],
          activeModel,
          tokensPerSecond,
          policy: effectivePolicy,
          latestReceipt,
        };
      });

    const getSnapshot = (): Effect.Effect<LocalComputeTelemetrySnapshot> =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const singleFlightOutcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const created =
                yield* Deferred.make<SingleFlightValue<LocalComputeTelemetrySnapshot>>();
              const leaderOrExisting = yield* Ref.modify(
                snapshotInFlightRef,
                (
                  existing,
                ): readonly [
                  {
                    readonly isLeader: boolean;
                    readonly deferred: Deferred.Deferred<
                      SingleFlightValue<LocalComputeTelemetrySnapshot>
                    >;
                  },
                  Deferred.Deferred<SingleFlightValue<LocalComputeTelemetrySnapshot>> | null,
                ] =>
                  existing !== null
                    ? [{ isLeader: false, deferred: existing }, existing]
                    : [{ isLeader: true, deferred: created }, created],
              );
              if (!leaderOrExisting.isLeader) {
                return yield* restore(Deferred.await(leaderOrExisting.deferred));
              }
              return yield* restore(computeSnapshot()).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    yield* Ref.update(snapshotInFlightRef, (current) =>
                      current === created ? null : current,
                    );
                    if (Exit.isSuccess(exit)) {
                      yield* Deferred.succeed(created, exit.value);
                    } else if (Exit.hasInterrupts(exit)) {
                      yield* Deferred.succeed(created, LEADER_ABORTED);
                    } else {
                      yield* Deferred.done(created, exit);
                    }
                  }),
                ),
              );
            }),
          );
          if (singleFlightOutcome !== LEADER_ABORTED) {
            return singleFlightOutcome;
          }
          continue;
        }
        return yield* computeSnapshot();
      });

    const getPolicy = () => router.getPolicy;

    const updatePolicy = (patch: TaskRoutingPolicyPatch) =>
      router.updatePolicy(patch).pipe(Effect.map((policy) => ({ policy })));

    const recordReceipt = (receipt: RoutingReceipt) =>
      Effect.gen(function* () {
        yield* router.recordReceipt(receipt);
        if (receipt.selectedServerId !== undefined && receipt.isLocal) {
          const snapshots = yield* registry.current;
          const matchedServer = snapshots.find((s) => s.id === receipt.selectedServerId);
          yield* router.setActiveModel({
            serverId: receipt.selectedServerId,
            modelId: receipt.selectedModel,
            endpoint: receipt.selectedEndpoint,
            ...(matchedServer?.engine !== undefined ? { engine: matchedServer.engine } : {}),
            lane: receipt.decidedLane,
          });
        }
      });

    const routeTask = (input: RouteTaskInput) =>
      Effect.gen(function* () {
        const [rawSnapshots, memory, storedActive] = yield* Effect.all(
          [registry.current, readUnifiedMemory(), router.getActiveModel],
          { concurrency: "unbounded" },
        );
        const snapshots = yield* resolveEffectiveServers(rawSnapshots);
        const [loadedModels, tokensPerSecond] = yield* Effect.all(
          [queryLoadedModels(snapshots), readTokensPerSecond(storedActive)],
          { concurrency: "unbounded" },
        );
        const receipt = yield* router.route(input, {
          servers: snapshots,
          loadedModels,
          memory,
          unifiedRamGb: memory.usedGb,
          tokensPerSecond,
          nowIso,
        });
        return { receipt };
      });

    const switchLocalModel = (
      input: SwitchLocalModelInput,
    ): Effect.Effect<SwitchLocalModelResult, TaskRoutingError> =>
      Effect.gen(function* () {
        const [rawSnapshots, memory] = yield* Effect.all([registry.current, readUnifiedMemory()], {
          concurrency: "unbounded",
        });
        const snapshots = yield* resolveEffectiveServers(rawSnapshots);
        const server = snapshots.find((candidate) => candidate.id === input.serverId);
        if (server !== undefined && server.models.length > 0) {
          const hasModel = server.models.some((m) => m.id === input.modelId);
          if (!hasModel) {
            return yield* new TaskRoutingError({
              code: "model_not_found",
              message: `Model "${input.modelId}" is not listed on server "${input.serverId}".`,
            });
          }
        }
        const endpoint = server?.baseUrl ?? `server://${input.serverId}`;
        const activeModel: ActiveLocalModelSelection = {
          serverId: input.serverId,
          modelId: input.modelId,
          endpoint,
          ...(server?.engine !== undefined ? { engine: server.engine } : {}),
          ...(input.lane !== undefined ? { lane: input.lane } : {}),
        };
        yield* router.setActiveModel(activeModel);

        const policy =
          input.lane !== undefined
            ? yield* router.updatePolicy({
                laneModels: {
                  [input.lane]: { serverId: input.serverId, modelId: input.modelId },
                },
              })
            : yield* router.updatePolicy({ mode: "manual" });

        const tokensPerSecond = yield* readTokensPerSecond(activeModel);
        const decidedLane = input.lane ?? "code";
        switchReceiptSeq += 1;
        const receipt: RoutingReceipt = Object.freeze({
          receiptId: `jev_switch_${switchReceiptSeq}_${Math.floor(performance.now())}`,
          timestamp: nowIso(),
          requestedMode: policy.mode,
          decidedLane,
          tier: decidedLane === "quick" ? "fast" : decidedLane === "deep" ? "frontier" : "balanced",
          selectedModel: input.modelId,
          selectedEndpoint: endpoint,
          selectedServerId: input.serverId,
          isLocal: true,
          reason:
            input.lane !== undefined
              ? `Assigned ${input.modelId} to ${input.lane} lane and switched active local model.`
              : `Switched active local model to ${input.modelId}.`,
          confidence: 1,
          stakesTriggered: false,
          stakesCategories: [],
          scorerMode: "manual-override",
          latencyMs: 0,
          ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
          unifiedRamGb: memory.usedGb,
        });
        yield* router.recordReceipt(receipt);
        return { activeModel, policy, receipt };
      });

    const unloadModel = (input: UnloadLocalModelInput) =>
      Effect.gen(function* () {
        const rawSnapshots = yield* registry.current;
        const isRegistered = rawSnapshots.some((candidate) => candidate.id === input.serverId);
        let result: UnloadLocalModelResult;
        if (!isRegistered && defaultLoopbackOllamaUrl !== null) {
          const discovered = yield* Effect.promise((signal) =>
            discoverLoopbackOllamaServer({
              baseUrl: defaultLoopbackOllamaUrl,
              fetchImpl,
              nowIso,
              signal,
            }),
          );
          if (discovered !== null && discovered.id === input.serverId) {
            const unloaded = yield* Effect.promise((signal) =>
              unloadLoopbackOllamaModel({
                baseUrl: discovered.baseUrl,
                modelId: input.modelId,
                fetchImpl,
                signal,
              }),
            );
            result = {
              unloaded,
              serverId: input.serverId,
              modelId: input.modelId,
              message: unloaded
                ? `Unloaded "${input.modelId}" from loopback Ollama.`
                : `Failed to unload "${input.modelId}" from loopback Ollama.`,
            };
          } else {
            result = yield* registry.unloadModel(input.serverId, input.modelId);
          }
        } else {
          result = yield* registry.unloadModel(input.serverId, input.modelId);
        }
        yield* invalidateResidencyCaches;
        if (result.unloaded) {
          const current = yield* router.getActiveModel;
          if (
            current !== null &&
            current.serverId === input.serverId &&
            current.modelId === input.modelId
          ) {
            yield* router.setActiveModel(null);
          }
        }
        return result;
      });

    const benchmarkLocalModels = (
      input: BenchmarkLocalModelsInput,
    ): Effect.Effect<BenchmarkLocalModelsResult, TaskRoutingError> =>
      Effect.gen(function* () {
        const startedAt = nowIso();
        const suiteStartMs = nowMs();

        const [snapshots, settingsOption] = yield* Effect.all(
          [registry.current, settingsService.getSettings.pipe(Effect.option)],
          { concurrency: "unbounded" },
        );

        const maxModels = Math.max(
          MIN_BENCHMARK_MAX_MODELS,
          Math.min(
            MAX_BENCHMARK_MAX_MODELS,
            Math.floor(input.maxModels ?? DEFAULT_BENCHMARK_MAX_MODELS),
          ),
        );
        const modelFilter =
          input.modelIds !== undefined && input.modelIds.length > 0
            ? new Set(input.modelIds)
            : null;

        const matchingServers = snapshots.filter(
          (server) =>
            server.enabled &&
            server.status === "ready" &&
            (input.serverId === undefined || server.id === input.serverId),
        );

        interface BenchmarkCandidate {
          readonly server: InferenceServerSnapshot;
          readonly model: InferenceServerSnapshot["models"][number];
          readonly effectiveBaseUrl: string;
          readonly chatCompletionsUrl: string | undefined;
          readonly autoDiscovered: boolean;
        }

        const allCandidates: Array<BenchmarkCandidate> = [];
        for (const server of matchingServers) {
          const configuredUrl = Option.isSome(settingsOption)
            ? settingsOption.value.inferenceServers[server.id]?.baseUrl
            : undefined;
          const effectiveBaseUrl = configuredUrl ?? server.baseUrl;
          const chatCompletionsUrl = resolveBenchmarkChatCompletionsUrl(effectiveBaseUrl);
          for (const model of server.models) {
            if (modelFilter !== null && !modelFilter.has(model.id)) continue;
            allCandidates.push({
              server,
              model,
              effectiveBaseUrl,
              chatCompletionsUrl,
              autoDiscovered: false,
            });
          }
        }

        // Fresh-install 1-click benchmark: when no registered servers are ready yet, auto-discover
        // native Ollama listening on loopback (strictly loopback-only, redirect: "error").
        if (
          allCandidates.length === 0 &&
          input.serverId === undefined &&
          defaultLoopbackOllamaUrl !== null
        ) {
          const discovered = yield* Effect.promise((signal) =>
            discoverLoopbackOllamaServer({
              baseUrl: defaultLoopbackOllamaUrl,
              fetchImpl,
              nowIso,
              signal,
            }),
          );
          if (discovered !== null) {
            const chatCompletionsUrl = resolveBenchmarkChatCompletionsUrl(discovered.baseUrl);
            for (const model of discovered.models) {
              if (modelFilter !== null && !modelFilter.has(model.id)) continue;
              allCandidates.push({
                server: discovered,
                model,
                effectiveBaseUrl: discovered.baseUrl,
                chatCompletionsUrl,
                autoDiscovered: true,
              });
            }
          }
        }

        // Prioritize strict loopback candidates ahead of non-loopback skipped candidates
        // so remote/cloud server catalogs cannot crowd out local models under `maxModels`.
        const orderedCandidates = [
          ...allCandidates.filter((c) => c.chatCompletionsUrl !== undefined),
          ...allCandidates.filter((c) => c.chatCompletionsUrl === undefined),
        ].slice(0, maxModels);

        interface RawBenchmarkOutcome {
          readonly entry: Omit<LocalModelBenchmarkEntry, "recommendedLane">;
          readonly vision?: boolean;
        }

        const rawOutcomes: Array<RawBenchmarkOutcome> = [];

        const uniqueCandidateServers: Array<InferenceServerSnapshot> = [];
        const seenCandidateServerIds = new Set<string>();
        for (const candidate of orderedCandidates) {
          if (
            candidate.chatCompletionsUrl !== undefined &&
            !seenCandidateServerIds.has(candidate.server.id)
          ) {
            seenCandidateServerIds.add(candidate.server.id);
            uniqueCandidateServers.push(candidate.server);
          }
        }
        const preLoadedModels =
          uniqueCandidateServers.length > 0
            ? yield* queryLoadedModels(uniqueCandidateServers).pipe(
                Effect.timeoutOption(Duration.millis(500)),
                Effect.map((opt) => (Option.isSome(opt) ? opt.value : [])),
                Effect.orElseSucceed(() => [] as ReadonlyArray<LoadedLocalModel>),
              )
            : ([] as ReadonlyArray<LoadedLocalModel>);
        const preResidentKeys = new Set(
          preLoadedModels.map((entry) => `${entry.serverId}::${entry.modelId}`),
        );

        // Strictly sequential 1-at-a-time execution (respects OLLAMA_MAX_LOADED_MODELS=1)
        for (const candidate of orderedCandidates) {
          const { server, model, chatCompletionsUrl } = candidate;
          const vision = model.capabilities?.image?.supported;

          if (chatCompletionsUrl === undefined) {
            const sizeBytes = nonNegativeInt(model.sizeBytes);
            rawOutcomes.push({
              entry: {
                serverId: server.id,
                serverName: server.displayName,
                modelId: model.id,
                ...(server.engine !== undefined ? { engine: server.engine } : {}),
                ...(sizeBytes !== undefined ? { sizeBytes } : {}),
                status: "skipped",
                ttftMs: null,
                tokensPerSecond: null,
                totalMs: 0,
                outputTokens: 0,
                unloadedAfterRun: false,
                error:
                  "Skipped: benchmark only runs on credential-free loopback servers (127.0.0.1, localhost, ::1) to guarantee $0 local cost.",
              },
              ...(vision !== undefined ? { vision } : {}),
            });
            continue;
          }

          let unloadedAfterRun = false;
          const attemptStartMs = nowMs();
          const wasPreResident = preResidentKeys.has(`${server.id}::${model.id}`);
          const unloadCandidate: Effect.Effect<void> = Effect.gen(function* () {
            // Never evict a model that was already hot/resident before the benchmark started.
            if (wasPreResident) return;
            // Never evict while interactive chat traffic is waiting or active on this server.
            if (
              Option.isSome(admissionOption) &&
              admissionOption.value.getQueueStats !== undefined
            ) {
              const stats = yield* admissionOption.value
                .getQueueStats(server.id)
                .pipe(Effect.orElseSucceed(() => null));
              if (stats !== null && stats.interactiveCount > 0) {
                return;
              }
            }
            if (candidate.autoDiscovered) {
              const unloaded = yield* Effect.promise((signal) =>
                unloadLoopbackOllamaModel({
                  baseUrl: candidate.effectiveBaseUrl,
                  modelId: model.id,
                  fetchImpl,
                  signal,
                }),
              ).pipe(Effect.catchCause(() => Effect.succeed(false)));
              unloadedAfterRun = unloaded;
            } else {
              const unloadResult = yield* registry
                .unloadModel(server.id, model.id)
                .pipe(Effect.catchCause(() => Effect.succeed({ unloaded: false })));
              unloadedAfterRun = unloadResult.unloaded;
            }
          });

          const runCandidateAttempt = Effect.promise((signal) =>
            runStreamingChatBenchmark({
              url: chatCompletionsUrl,
              modelId: model.id,
              fetchImpl,
              signal,
              nowMs,
            }),
          ).pipe(
            Effect.timeoutOption(Duration.millis(benchmarkTimeoutMs)),
            Effect.ensuring(unloadCandidate),
          );

          let attempt: SingleBenchmarkAttempt;
          if (Option.isSome(admissionOption)) {
            const admitted = yield* Effect.scoped(
              Effect.gen(function* () {
                yield* admissionOption.value.admit({
                  serverId: server.id,
                  purpose: "background",
                });
                return yield* runCandidateAttempt;
              }),
            ).pipe(
              Effect.map((opt) => ({ admitted: true as const, opt })),
              Effect.catchTags({
                InferenceAdmissionError: (error) =>
                  Effect.succeed({
                    admitted: false as const,
                    message: error.message,
                  }),
              }),
            );
            if (!admitted.admitted) {
              attempt = {
                status: "error",
                ttftMs: null,
                tokensPerSecond: null,
                totalMs: round1(Math.max(0, nowMs() - attemptStartMs)),
                outputTokens: 0,
                error: admitted.message,
              };
            } else {
              attempt = Option.isSome(admitted.opt)
                ? admitted.opt.value
                : {
                    status: "error",
                    ttftMs: null,
                    tokensPerSecond: null,
                    totalMs: round1(Math.max(0, nowMs() - attemptStartMs)),
                    outputTokens: 0,
                    error: `Benchmark timed out after ${Math.max(1, Math.round(benchmarkTimeoutMs / 1000))}s.`,
                  };
            }
          } else {
            const attemptOption = yield* runCandidateAttempt;
            attempt = Option.isSome(attemptOption)
              ? attemptOption.value
              : {
                  status: "error",
                  ttftMs: null,
                  tokensPerSecond: null,
                  totalMs: round1(Math.max(0, nowMs() - attemptStartMs)),
                  outputTokens: 0,
                  error: `Benchmark timed out after ${Math.max(1, Math.round(benchmarkTimeoutMs / 1000))}s.`,
                };
          }

          const sizeBytes = nonNegativeInt(model.sizeBytes);
          rawOutcomes.push({
            entry: {
              serverId: server.id,
              serverName: server.displayName,
              modelId: model.id,
              ...(server.engine !== undefined ? { engine: server.engine } : {}),
              ...(sizeBytes !== undefined ? { sizeBytes } : {}),
              status: attempt.status,
              ttftMs: attempt.ttftMs,
              tokensPerSecond: attempt.tokensPerSecond,
              totalMs: attempt.totalMs,
              outputTokens: attempt.outputTokens,
              unloadedAfterRun,
              ...(attempt.error !== undefined ? { error: attempt.error } : {}),
            },
            ...(vision !== undefined ? { vision } : {}),
          });
        }

        const laneCandidates: ReadonlyArray<BenchmarkLaneCandidate> = rawOutcomes.map((item) => ({
          serverId: item.entry.serverId,
          modelId: item.entry.modelId,
          status: item.entry.status,
          ttftMs: item.entry.ttftMs,
          tokensPerSecond: item.entry.tokensPerSecond,
          ...(item.entry.sizeBytes !== undefined ? { sizeBytes: item.entry.sizeBytes } : {}),
          ...(item.vision !== undefined ? { vision: item.vision } : {}),
        }));

        const recommendedLaneModels = computeRecommendedLaneModels(laneCandidates);
        const entries: Array<LocalModelBenchmarkEntry> = rawOutcomes.map((item, idx) => ({
          ...item.entry,
          recommendedLane: primaryRecommendedLaneForEntry(
            laneCandidates[idx]!,
            recommendedLaneModels,
          ),
        }));

        const hasRecommendations = Object.keys(recommendedLaneModels).length > 0;
        let appliedPolicy: TaskRoutingPolicy | undefined;
        if (input.autoApplyLanes === true && hasRecommendations) {
          const updated = yield* updatePolicy({
            enabled: true,
            mode: "auto-jev",
            laneModels: recommendedLaneModels,
          });
          appliedPolicy = updated.policy;
        }

        yield* invalidateResidencyCaches;
        const completedAt = nowIso();
        const totalDurationMs = round1(Math.max(0, nowMs() - suiteStartMs));

        return {
          startedAt,
          completedAt,
          totalDurationMs,
          costUsd: 0 as const,
          entries,
          recommendedLaneModels,
          ...(appliedPolicy !== undefined ? { appliedPolicy } : {}),
        };
      });

    return LocalComputeTelemetry.of({
      getSnapshot,
      getPolicy,
      updatePolicy,
      routeTask,
      recordReceipt,
      switchLocalModel,
      unloadModel,
      benchmarkLocalModels,
    });
  });

export const layer = Layer.effect(LocalComputeTelemetry, makeWith());
