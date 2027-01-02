// @effect-diagnostics nodeBuiltinImport:off - Queries os/child_process/fs for host telemetry and isolated coding benchmark execution.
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
 * - 6-category real-work benchmarks (`speed`, `coding`, `tools`, `long_doc`, `everyday`, `vision`)
 *   with isolated child-process coding evaluation, stop/resume, and per-computer persistence.
 *
 * @module inference/LocalComputeTelemetry
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BENCHMARK_CATEGORIES,
  type BenchmarkCategory,
  type BenchmarkCategoryResult,
  type BenchmarkRunIdInput,
  type BenchmarkRunState,
  INTEL_MAC_COMPUTE_ADVISORY,
  type ActiveLocalModelSelection,
  type AvailableLocalModel,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type ComputePlatformKind,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type ListBenchmarkHistoryInput,
  type ListBenchmarkHistoryResult,
  type LoadedLocalModel,
  type LocalComputeTelemetrySnapshot,
  type LocalModelBenchmarkEntry,
  type LocalModelBenchmarkStatus,
  type MemoryPressureLevel,
  type NvidiaGpuTelemetry,
  type RouteTaskInput,
  type RouteTaskResult,
  type RoutingReceipt,
  type StartBenchmarkRunInput,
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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as BenchmarkHistoryStore from "../persistence/BenchmarkHistoryStore.ts";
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
  discoverLoopbackInferenceServers,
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
const NVIDIA_SMI_TIMEOUT = Duration.millis(4000);
const WINDOWS_NVIDIA_SMI_FALLBACKS = [
  "C:\\Windows\\System32\\nvidia-smi.exe",
  "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
] as const;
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
    const rawUsedMiB = Number(parts[1]);
    const totalMiB = Number(parts[2]);
    const rawUtil = parts[3] !== undefined ? Number(parts[3]) : Number.NaN;
    if (!name || !Number.isFinite(totalMiB) || totalMiB <= 0) {
      continue;
    }
    // Windows WDDM drivers sometimes emit `[N/A]` or `[Not Supported]` for `memory.used`;
    // preserve the detected GPU VRAM capacity instead of dropping the GPU completely.
    const usedMiB = Number.isFinite(rawUsedMiB) ? rawUsedMiB : 0;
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
  readonly categoryResults?: ReadonlyArray<BenchmarkCategoryResult>;
}

function categoryScore(
  candidate: BenchmarkLaneCandidate,
  category: BenchmarkCategory,
): number | undefined {
  const found = candidate.categoryResults?.find(
    (entry) => entry.category === category && entry.status === "ok" && entry.score !== null,
  );
  return found?.score ?? undefined;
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

  const speedScore = categoryScore(candidate, "speed");
  const codingScore = categoryScore(candidate, "coding");
  const toolsScore = categoryScore(candidate, "tools");
  const longDocScore = categoryScore(candidate, "long_doc");
  const everydayScore = categoryScore(candidate, "everyday");
  const visionScore = categoryScore(candidate, "vision");

  switch (lane) {
    case "vision": {
      let score = visionScore !== undefined ? visionScore * 1.5 : 0;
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
      if (speedScore !== undefined) score += speedScore * 0.6;
      if (everydayScore !== undefined) score += everydayScore * 0.4;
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
      let score =
        codingScore !== undefined || toolsScore !== undefined
          ? (codingScore ?? 0) * 1.4 + (toolsScore ?? 0) * 0.7 + (coding ? 40 : 0)
          : coding
            ? 160
            : 0;
      score += Math.min(tps, 120) * 0.9;
      if (sizeGb >= 8 && sizeGb <= 28) score += 45;
      else if (sizeGb > 28) score += 20;
      else score += sizeGb * 3;
      if (candidate.tokensPerSecond !== null && candidate.tokensPerSecond < 8) score -= 40;
      return score;
    }
    case "deep": {
      let score =
        longDocScore !== undefined || codingScore !== undefined || everydayScore !== undefined
          ? (longDocScore ?? 0) * 1.1 + (codingScore ?? 0) * 0.7 + (everydayScore ?? 0) * 0.5
          : 0;
      score += Math.min(sizeGb, 80) * 3.5;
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

// Deterministic 1x1 PNG (valid PNG header + IHDR + IDAT + IEND) for vision capability checks.
const VISION_BENCHMARK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const CODING_BENCHMARK_PROMPT =
  "Write a plain JavaScript function named mergeIntervals(intervals) (no TypeScript types, no imports, no exports) that merges overlapping [start, end] intervals and returns them sorted by start. Wrap only the function in a ```js code block.";

const EVERYDAY_BENCHMARK_PROMPT =
  'Reply with ONLY a valid JSON object (no markdown fences, no extra text) having exactly two keys: "items" (an array of 3 distinct fruits excluding apple and banana) and "count" (number 3).';

const LONG_DOC_NEEDLES = {
  codename: "AURORA-7",
  port: "9443",
  owner: "Elena Vance",
} as const;

function buildLongDocBenchmarkPrompt(): string {
  const fillerSection =
    "System telemetry log entry: node capacity balanced across primary compute workers, memory headroom verified within safe operational threshold, heartbeat interval nominal, disk cache clean, queue latency under budget. ";
  const prefix = fillerSection.repeat(42);
  const middle = fillerSection.repeat(42);
  const suffix = fillerSection.repeat(42);
  return [
    "Read the following engineering dossier carefully and extract three exact facts.",
    prefix,
    `FACT 1 — PROJECT_CODENAME: ${LONG_DOC_NEEDLES.codename}`,
    middle,
    `FACT 2 — FAILOVER_PORT: ${LONG_DOC_NEEDLES.port}`,
    suffix,
    `FACT 3 — PRIMARY_OWNER: ${LONG_DOC_NEEDLES.owner}`,
    'Reply ONLY with a JSON object containing keys "codename", "port", and "owner" matching those exact values.',
  ].join("\n");
}

const TOOLS_BENCHMARK_SCHEMA = [
  {
    type: "function",
    function: {
      name: "lookup_calendar_event",
      description: "Look up calendar events on a given YYYY-MM-DD date.",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date in YYYY-MM-DD format" },
        },
        required: ["date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_email",
      description: "Send an email message.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string" },
          subject: { type: "string" },
        },
        required: ["to", "subject"],
      },
    },
  },
] as const;

const CodingRunnerResultSchema = Schema.fromJsonString(
  Schema.Struct({
    passed: Schema.Number,
    total: Schema.Number,
    error: Schema.optional(Schema.String),
  }),
);
const decodeCodingRunnerResult = Schema.decodeUnknownSync(CodingRunnerResultSchema);

const EverydayOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(Schema.String),
    count: Schema.Number,
  }),
);
const decodeEverydayOutput = Schema.decodeUnknownSync(EverydayOutputSchema);

const LongDocOutputSchema = Schema.fromJsonString(
  Schema.Struct({
    codename: Schema.optional(Schema.String),
    port: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    owner: Schema.optional(Schema.String),
  }),
);
const decodeLongDocOutput = Schema.decodeUnknownSync(LongDocOutputSchema);

const ToolsArgsSchema = Schema.fromJsonString(
  Schema.Struct({ date: Schema.optional(Schema.String) }),
);
const decodeToolsArgs = Schema.decodeUnknownSync(ToolsArgsSchema);

const ISOLATED_CODING_RUNNER = [
  "const _stdin = process.stdin;",
  "const _stdoutWrite = process.stdout.write.bind(process.stdout);",
  "for (const k of ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'mainModule', 'exit', 'kill', 'abort']) {",
  "  try { Object.defineProperty(process, k, { value: undefined, writable: false, configurable: false }); } catch { try { delete process[k]; } catch {} }",
  "}",
  "for (const g of ['process', 'fetch', 'require']) {",
  "  try { Object.defineProperty(globalThis, g, { value: undefined, writable: false, configurable: false }); } catch { try { globalThis[g] = undefined; } catch {} }",
  "}",
  "let src = '';",
  "_stdin.setEncoding('utf8');",
  "_stdin.on('data', (chunk) => { if (src.length < 32768) src += chunk; });",
  "_stdin.on('end', () => {",
  "  try {",
  "    if (/\\bimport\\s*\\(|\\brequire\\s*\\(|\\bprocess\\b|\\bchild_process\\b/.test(src)) {",
  "      _stdoutWrite(JSON.stringify({ passed: 0, total: 4, error: 'Disallowed host reference in candidate code.' }));",
  "      return;",
  "    }",
  "    const factory = new Function('process','require','module','exports','global','globalThis','fetch','setTimeout','setInterval', '\"use strict\";\\n' + src + '\\nreturn typeof mergeIntervals === \"function\" ? mergeIntervals : null;');",
  "    const fn = factory(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);",
  "    if (typeof fn !== 'function') {",
  "      _stdoutWrite(JSON.stringify({ passed: 0, total: 4, error: 'Function mergeIntervals was not defined.' }));",
  "      return;",
  "    }",
  "    const cases = [",
  "      { input: [[1,3],[2,6],[8,10],[15,18]], expected: [[1,6],[8,10],[15,18]] },",
  "      { input: [[1,4],[4,5]], expected: [[1,5]] },",
  "      { input: [[6,8],[1,3],[2,4]], expected: [[1,4],[6,8]] },",
  "      { input: [], expected: [] }",
  "    ];",
  "    let passed = 0;",
  "    for (const c of cases) {",
  "      const actual = fn(c.input.map((pair) => [pair[0], pair[1]]));",
  "      if (JSON.stringify(actual) === JSON.stringify(c.expected)) passed += 1;",
  "    }",
  "    _stdoutWrite(JSON.stringify({ passed, total: cases.length }));",
  "  } catch (err) {",
  "    _stdoutWrite(JSON.stringify({ passed: 0, total: 4, error: err && err.message ? String(err.message) : 'Runtime error' }));",
  "  }",
  "});",
].join("\n");

export function extractCodeFence(text: string): string {
  const fence = /```(?:js|javascript|ts|typescript)?\s*\r?\n([\s\S]*?)```/i.exec(text);
  const raw = (fence?.[1] ?? text).trim();
  return raw.replace(/^\s*export\s+(?:default\s+)?/, "");
}

/**
 * Evaluates generated JavaScript code strictly inside an isolated child process
 * (`--permission` with zero allow flags, `env: {}`, `--max-old-space-size=64`, empty temp `cwd`,
 * locked-down `globalThis.process`, and 1s SIGKILL).
 */
async function resolveIsolatedNodeRunner(): Promise<{
  readonly executable: string;
  readonly env: NodeJS.ProcessEnv;
} | null> {
  const isWindows = NodePath.sep === "\\";
  const baseEnv: NodeJS.ProcessEnv =
    isWindows && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};

  // Packaged Electron backend runs inside the Electron binary; without ELECTRON_RUN_AS_NODE=1,
  // spawning process.execPath launches a duplicate Electron GUI instance instead of Node.js.
  if (typeof process.versions.electron === "string" && process.versions.electron.length > 0) {
    return {
      executable: process.execPath,
      env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" },
    };
  }

  // Single-Executable Application (SEA) binaries ignore `-e` and re-launch the Alstead server CLI.
  let runningAsSea = false;
  try {
    const sea = (await import("node:sea")) as { readonly isSea?: () => boolean };
    runningAsSea = typeof sea.isSea === "function" && sea.isSea();
  } catch {
    runningAsSea = false;
  }

  if (runningAsSea) {
    const pathEntries = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
    const candidateName = isWindows ? "node.exe" : "node";
    for (const dir of pathEntries) {
      const candidate = NodePath.join(dir, candidateName);
      if (candidate === process.execPath) continue;
      try {
        await NodeFSP.access(candidate);
        return { executable: candidate, env: baseEnv };
      } catch {
        // continue scanning PATH
      }
    }
    return null;
  }

  return { executable: process.execPath, env: baseEnv };
}

export async function runCodingTestsInIsolatedProcess(
  modelOutput: string,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<{
  readonly passed: number;
  readonly total: number;
  readonly timedOut: boolean;
  readonly error?: string;
}> {
  const code = extractCodeFence(modelOutput);
  if (!code) {
    return { passed: 0, total: 4, timedOut: false, error: "No code returned by model." };
  }
  if (code.length > 16_384) {
    return { passed: 0, total: 4, timedOut: false, error: "Generated code exceeded 16 KB limit." };
  }

  const runner = await resolveIsolatedNodeRunner();
  if (runner === null) {
    return {
      passed: 0,
      total: 4,
      timedOut: false,
      error: "Isolated coding benchmark requires a standalone Node.js runtime.",
    };
  }

  const timeoutMs = Math.max(100, Math.min(2_000, options?.timeoutMs ?? 1_000));
  const emptyCwd = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-bench-"));

  try {
    return await new Promise((resolve) => {
      const child = NodeChildProcess.spawn(
        runner.executable,
        ["--permission", "--max-old-space-size=64", "-e", ISOLATED_CODING_RUNNER],
        {
          cwd: emptyCwd,
          env: runner.env,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;

      const finish = (result: {
        readonly passed: number;
        readonly total: number;
        readonly timedOut: boolean;
        readonly error?: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        options?.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      const onAbort = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors if already exited.
        }
        finish({ passed: 0, total: 4, timedOut: false, error: "Benchmark cancelled." });
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      // @effect-diagnostics-next-line globalTimers:off -- Hard 1s SIGKILL watchdog on isolated benchmark child process.
      const killTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors if already exited.
        }
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < 16_384) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 4_096) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        finish({
          passed: 0,
          total: 4,
          timedOut: false,
          error: err.message || "Failed to spawn isolated runner.",
        });
      });
      child.on("close", () => {
        if (timedOut) {
          finish({
            passed: 0,
            total: 4,
            timedOut: true,
            error: `Isolated coding runner timed out after ${timeoutMs}ms (SIGKILL).`,
          });
          return;
        }
        try {
          const parsed = decodeCodingRunnerResult(stdout.trim());
          finish({
            passed: Math.max(0, Math.floor(parsed.passed)),
            total: Math.max(1, Math.floor(parsed.total)),
            timedOut: false,
            ...(parsed.error !== undefined ? { error: parsed.error } : {}),
          });
        } catch {
          finish({
            passed: 0,
            total: 4,
            timedOut: false,
            error: stderr.trim() || "Isolated coding runner produced invalid output.",
          });
        }
      });

      child.stdin?.end(code, "utf8");
    });
  } finally {
    await NodeFSP.rm(emptyCwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runSingleNonStreamingChat(input: {
  readonly url: string;
  readonly modelId: string;
  readonly messages: ReadonlyArray<Record<string, unknown>>;
  readonly tools?: ReadonlyArray<Record<string, unknown>>;
  readonly maxTokens: number;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
}): Promise<{
  readonly ok: boolean;
  readonly content: string;
  readonly toolCalls: ReadonlyArray<{
    readonly id?: string;
    readonly name: string;
    readonly argumentsRaw: string;
  }>;
  readonly durationMs: number;
  readonly tokensPerSecond: number | null;
  readonly error?: string;
}> {
  const startedMs = input.nowMs();
  try {
    const response = await input.fetchImpl(input.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      redirect: "error",
      signal: input.signal,
      body: JSON.stringify({
        model: input.modelId,
        messages: input.messages,
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        stream: false,
        max_tokens: input.maxTokens,
        temperature: 0,
      }),
    });
    const durationMs = round1(Math.max(0, input.nowMs() - startedMs));
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        content: "",
        toolCalls: [],
        durationMs,
        tokensPerSecond: null,
        error: `Refused HTTP ${response.status} redirect; benchmark only permits direct loopback responses.`,
      };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        content: "",
        toolCalls: [],
        durationMs,
        tokensPerSecond: null,
        error: `Local server returned HTTP ${response.status}.`,
      };
    }
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > BENCHMARK_MAX_STREAM_BYTES) {
      return {
        ok: false,
        content: "",
        toolCalls: [],
        durationMs,
        tokensPerSecond: null,
        error: "Response exceeded size limit.",
      };
    }
    const parsed = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(rawText);
    if (!isRecord(parsed)) {
      return {
        ok: false,
        content: "",
        toolCalls: [],
        durationMs,
        tokensPerSecond: null,
        error: "Malformed JSON response.",
      };
    }
    let tokensPerSecond: number | null = null;
    if (isRecord(parsed.usage)) {
      const comp = nonNegativeInt(parsed.usage.completion_tokens);
      if (comp !== undefined && comp > 0 && durationMs > 0) {
        tokensPerSecond = round1((comp / durationMs) * 1000);
      }
    }
    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
    const msg = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    const content = typeof msg?.content === "string" ? msg.content : "";
    const toolCalls: Array<{
      readonly id?: string;
      readonly name: string;
      readonly argumentsRaw: string;
    }> = [];
    if (Array.isArray(msg?.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!isRecord(tc) || !isRecord(tc.function)) continue;
        const name = typeof tc.function.name === "string" ? tc.function.name : "";
        const argumentsRaw =
          typeof tc.function.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {});
        if (name) {
          toolCalls.push({
            ...(typeof tc.id === "string" ? { id: tc.id } : {}),
            name,
            argumentsRaw,
          });
        }
      }
    }
    return { ok: true, content, toolCalls, durationMs, tokensPerSecond };
  } catch (err) {
    const durationMs = round1(Math.max(0, input.nowMs() - startedMs));
    return {
      ok: false,
      content: "",
      toolCalls: [],
      durationMs,
      tokensPerSecond: null,
      error: err instanceof Error && err.message.trim() ? err.message : String(err),
    };
  }
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

async function runCategoryBenchmark(input: {
  readonly category: BenchmarkCategory;
  readonly url: string;
  readonly modelId: string;
  readonly visionSupported: boolean | undefined;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
  readonly nowMs: () => number;
}): Promise<{
  readonly result: BenchmarkCategoryResult;
  readonly speedAttempt?: SingleBenchmarkAttempt;
}> {
  const startedMs = input.nowMs();
  switch (input.category) {
    case "speed": {
      const attempt = await runStreamingChatBenchmark({
        url: input.url,
        modelId: input.modelId,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (attempt.status !== "ok") {
        return {
          speedAttempt: attempt,
          result: {
            category: "speed",
            status: "error",
            score: null,
            durationMs: attempt.totalMs,
            tokensPerSecond: null,
            ttftMs: attempt.ttftMs,
            detail: attempt.error ?? "Speed probe failed.",
          },
        };
      }
      const tps = attempt.tokensPerSecond ?? 0;
      const ttft = attempt.ttftMs ?? 2_000;
      const score = Math.max(
        10,
        Math.min(100, Math.round(Math.min(tps, 100) * 0.75 + Math.max(0, 25 - ttft / 100))),
      );
      return {
        speedAttempt: attempt,
        result: {
          category: "speed",
          status: "ok",
          score,
          durationMs: attempt.totalMs,
          tokensPerSecond: attempt.tokensPerSecond,
          ttftMs: attempt.ttftMs,
          detail: `${attempt.tokensPerSecond?.toFixed(1) ?? "—"} tok/s · ${attempt.ttftMs !== null ? `${Math.round(attempt.ttftMs)} ms` : "—"} TTFT`,
        },
      };
    }

    case "coding": {
      const chat = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: [{ role: "user", content: CODING_BENCHMARK_PROMPT }],
        maxTokens: 256,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (!chat.ok) {
        return {
          result: {
            category: "coding",
            status: "error",
            score: null,
            durationMs: chat.durationMs,
            tokensPerSecond: null,
            ttftMs: null,
            detail: chat.error ?? "Coding request failed.",
          },
        };
      }
      const testRun = await runCodingTestsInIsolatedProcess(chat.content, {
        signal: input.signal,
      });
      const durationMs = round1(Math.max(0, input.nowMs() - startedMs));
      const score = Math.round((testRun.passed / testRun.total) * 100);
      return {
        result: {
          category: "coding",
          status: "ok",
          score,
          durationMs,
          tokensPerSecond: chat.tokensPerSecond,
          ttftMs: null,
          detail:
            testRun.error !== undefined && testRun.passed === 0
              ? `0/${testRun.total} tests passed (${testRun.error})`
              : `Passed ${testRun.passed}/${testRun.total} hidden tests in isolated process`,
        },
      };
    }

    case "tools": {
      const turn1Messages: Array<Record<string, unknown>> = [
        {
          role: "system",
          content: "You have tools available. Always call the matching tool before answering.",
        },
        {
          role: "user",
          content: "Check my calendar for 2026-12-31 using lookup_calendar_event.",
        },
      ];
      const first = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: turn1Messages,
        tools: TOOLS_BENCHMARK_SCHEMA as unknown as ReadonlyArray<Record<string, unknown>>,
        maxTokens: 128,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (!first.ok) {
        return {
          result: {
            category: "tools",
            status: "error",
            score: null,
            durationMs: first.durationMs,
            tokensPerSecond: null,
            ttftMs: null,
            detail: first.error ?? "Tool call turn failed.",
          },
        };
      }
      const call = first.toolCalls.find((tc) => tc.name === "lookup_calendar_event");
      if (!call) {
        return {
          result: {
            category: "tools",
            status: "ok",
            score: 0,
            durationMs: first.durationMs,
            tokensPerSecond: first.tokensPerSecond,
            ttftMs: null,
            detail: "Answered in text instead of calling lookup_calendar_event.",
          },
        };
      }
      let dateArg = "";
      try {
        dateArg = decodeToolsArgs(call.argumentsRaw).date ?? "";
      } catch {
        dateArg = "";
      }
      let score = dateArg.includes("2026-12-31") ? 55 : 25;
      const second = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: [
          ...turn1Messages,
          {
            role: "assistant",
            content: first.content,
            tool_calls: [
              {
                id: call.id ?? "call_1",
                type: "function",
                function: { name: call.name, arguments: call.argumentsRaw },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: call.id ?? "call_1",
            content: JSON.stringify({ events: ["10:00 Design Review with Mia"] }),
          },
        ],
        maxTokens: 128,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      const durationMs = round1(Math.max(0, input.nowMs() - startedMs));
      const grounded = second.ok && /design review|mia|10:00/i.test(second.content);
      if (grounded) score += 45;
      return {
        result: {
          category: "tools",
          status: "ok",
          score,
          durationMs,
          tokensPerSecond: second.tokensPerSecond ?? first.tokensPerSecond,
          ttftMs: null,
          detail: grounded
            ? "Called lookup_calendar_event and grounded final answer."
            : "Called tool but did not ground final answer.",
        },
      };
    }

    case "long_doc": {
      const chat = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: [{ role: "user", content: buildLongDocBenchmarkPrompt() }],
        maxTokens: 128,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (!chat.ok) {
        return {
          result: {
            category: "long_doc",
            status: "error",
            score: null,
            durationMs: chat.durationMs,
            tokensPerSecond: null,
            ttftMs: null,
            detail: chat.error ?? "Long-document probe failed.",
          },
        };
      }
      let hits = 0;
      try {
        const decoded = decodeLongDocOutput(stripJsonFences(chat.content));
        if (decoded.codename?.toUpperCase().includes(LONG_DOC_NEEDLES.codename)) hits += 1;
        if (String(decoded.port ?? "").includes(LONG_DOC_NEEDLES.port)) hits += 1;
        if (decoded.owner?.toLowerCase().includes("elena vance")) hits += 1;
      } catch {
        const upper = chat.content.toUpperCase();
        if (upper.includes(LONG_DOC_NEEDLES.codename)) hits += 1;
        if (upper.includes(LONG_DOC_NEEDLES.port)) hits += 1;
        if (upper.includes("ELENA VANCE")) hits += 1;
      }
      const score = Math.round((hits / 3) * 100);
      return {
        result: {
          category: "long_doc",
          status: "ok",
          score,
          durationMs: chat.durationMs,
          tokensPerSecond: chat.tokensPerSecond,
          ttftMs: null,
          detail: `Retrieved ${hits}/3 facts across ~4K-token context`,
        },
      };
    }

    case "everyday": {
      const chat = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: [{ role: "user", content: EVERYDAY_BENCHMARK_PROMPT }],
        maxTokens: 96,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (!chat.ok) {
        return {
          result: {
            category: "everyday",
            status: "error",
            score: null,
            durationMs: chat.durationMs,
            tokensPerSecond: null,
            ttftMs: null,
            detail: chat.error ?? "Everyday instruction probe failed.",
          },
        };
      }
      let score = 0;
      let detail = "Did not follow strict JSON constraint.";
      try {
        const parsed = decodeEverydayOutput(stripJsonFences(chat.content));
        const normalized = parsed.items.map((item) => item.trim().toLowerCase()).filter(Boolean);
        const unique = new Set(normalized);
        const noForbidden = !unique.has("apple") && !unique.has("banana");
        if (parsed.count === 3 && unique.size === 3 && noForbidden) {
          score = 100;
          detail = "Followed strict JSON, count=3, and exclusion rules.";
        } else {
          score = 50;
          detail = "Valid JSON returned but missed one constraint.";
        }
      } catch {
        score = chat.content.trim().length > 0 ? 15 : 0;
      }
      return {
        result: {
          category: "everyday",
          status: "ok",
          score,
          durationMs: chat.durationMs,
          tokensPerSecond: chat.tokensPerSecond,
          ttftMs: null,
          detail,
        },
      };
    }

    case "vision": {
      if (!isBenchmarkVisionModel(input.modelId, input.visionSupported)) {
        return {
          result: {
            category: "vision",
            status: "skipped",
            score: null,
            durationMs: 0,
            tokensPerSecond: null,
            ttftMs: null,
            detail: "Skipped: model does not advertise vision support.",
          },
        };
      }
      const chat = await runSingleNonStreamingChat({
        url: input.url,
        modelId: input.modelId,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What color is this image? Reply in one short sentence." },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${VISION_BENCHMARK_PNG_BASE64}` },
              },
            ],
          },
        ],
        maxTokens: 64,
        fetchImpl: input.fetchImpl,
        signal: input.signal,
        nowMs: input.nowMs,
      });
      if (!chat.ok) {
        return {
          result: {
            category: "vision",
            status: "error",
            score: null,
            durationMs: chat.durationMs,
            tokensPerSecond: null,
            ttftMs: null,
            detail: chat.error ?? "Vision request failed.",
          },
        };
      }
      const trimmed = chat.content.trim();
      const score = trimmed.length === 0 ? 0 : /red|crimson|scarlet/i.test(trimmed) ? 100 : 80;
      return {
        result: {
          category: "vision",
          status: "ok",
          score,
          durationMs: chat.durationMs,
          tokensPerSecond: chat.tokensPerSecond,
          ttftMs: null,
          detail: trimmed ? `Vision response: ${trimmed.slice(0, 80)}` : "Empty vision response.",
        },
      };
    }
  }
}

export function computeOverallCategoryScore(
  categoryResults: ReadonlyArray<BenchmarkCategoryResult>,
): number | null {
  const scored = categoryResults.filter((r) => r.status === "ok" && r.score !== null);
  if (scored.length === 0) return null;
  const total = scored.reduce((sum, r) => sum + (r.score ?? 0), 0);
  return Math.round(total / scored.length);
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
    readonly startBenchmarkRun: (
      input: StartBenchmarkRunInput,
    ) => Effect.Effect<BenchmarkRunState, TaskRoutingError>;
    readonly stopBenchmarkRun: (
      input: BenchmarkRunIdInput,
    ) => Effect.Effect<BenchmarkRunState, TaskRoutingError>;
    readonly resumeBenchmarkRun: (
      input: BenchmarkRunIdInput,
    ) => Effect.Effect<BenchmarkRunState, TaskRoutingError>;
    readonly listBenchmarkHistory: (
      input: ListBenchmarkHistoryInput,
    ) => Effect.Effect<ListBenchmarkHistoryResult, TaskRoutingError>;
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
    const benchmarkStoreOption = yield* Effect.serviceOption(
      BenchmarkHistoryStore.BenchmarkHistoryStore,
    );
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
      readonly value: ReadonlyArray<InferenceServerSnapshot>;
      readonly expiresAtMs: number;
    } | null>(null);
    const loopbackInFlightRef = yield* Ref.make<Deferred.Deferred<
      SingleFlightValue<ReadonlyArray<InferenceServerSnapshot>>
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
          let nvidiaOut = yield* runQuickCommand("nvidia-smi", NVIDIA_SMI_ARGS, NVIDIA_SMI_TIMEOUT);
          if (!nvidiaOut.trim() && platform === "win32") {
            for (const candidatePath of WINDOWS_NVIDIA_SMI_FALLBACKS) {
              nvidiaOut = yield* runQuickCommand(
                candidatePath,
                NVIDIA_SMI_ARGS,
                NVIDIA_SMI_TIMEOUT,
              );
              if (nvidiaOut.trim()) break;
            }
          }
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
          // Fallback to cached hardware GPU probe (5s timeout in ComputerHardware) if live
          // nvidia-smi timed out (e.g. Windows laptop dGPU waking from D3cold).
          const cachedGpus = Option.isSome(hw) ? hw.value.gpus : [];
          const nvidiaCachedGpus = cachedGpus.filter((gpu) => gpu.memoryBytes > 0);
          if (nvidiaCachedGpus.length > 0) {
            const vramTotalGb = round1(
              nvidiaCachedGpus.reduce((sum, gpu) => sum + gpu.memoryBytes, 0) / GIB,
            );
            const primaryGpu = nvidiaCachedGpus[0]!;
            const isNvidia = /nvidia|geforce|rtx|gtx|quadro|tesla/i.test(primaryGpu.name);
            return {
              totalGb,
              usedGb,
              availableGb,
              unifiedMemory: false,
              ...(chip !== undefined ? { chip } : {}),
              pressure: pressureFromRatio(usedGb, totalGb),
              platformKind: isNvidia ? "nvidia-cuda" : "cpu-only",
              acceleratorLabel: isNvidia ? `${primaryGpu.name} (CUDA)` : primaryGpu.name,
              memoryLabel: "VRAM",
              vramUsedGb: 0,
              vramTotalGb,
              gpus: nvidiaCachedGpus.map((gpu) => {
                const gpuVramGb = round1(gpu.memoryBytes / GIB);
                return {
                  name: gpu.name,
                  vramUsedGb: 0,
                  vramTotalGb: gpuVramGb,
                  vramAvailableGb: gpuVramGb,
                };
              }),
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

    const discoverLoopbackCached = (): Effect.Effect<ReadonlyArray<InferenceServerSnapshot>> =>
      Effect.gen(function* () {
        if (defaultLoopbackOllamaUrl === null) return [];
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const now = nowMs();
          const cached = yield* Ref.get(loopbackDiscoveryCacheRef);
          if (cached !== null && now < cached.expiresAtMs) {
            return cached.value;
          }
          const singleFlightOutcome = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const created =
                yield* Deferred.make<SingleFlightValue<ReadonlyArray<InferenceServerSnapshot>>>();
              const leaderOrExisting = yield* Ref.modify(
                loopbackInFlightRef,
                (
                  existing,
                ): readonly [
                  {
                    readonly isLeader: boolean;
                    readonly deferred: Deferred.Deferred<
                      SingleFlightValue<ReadonlyArray<InferenceServerSnapshot>>
                    >;
                  },
                  Deferred.Deferred<
                    SingleFlightValue<ReadonlyArray<InferenceServerSnapshot>>
                  > | null,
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
                  discoverLoopbackInferenceServers({
                    ollamaBaseUrl: defaultLoopbackOllamaUrl,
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
                        exit.value.length === 0 ? loopbackNegativeCacheTtlMs : snapshotCacheTtlMs;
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
          discoverLoopbackInferenceServers({
            ollamaBaseUrl: defaultLoopbackOllamaUrl,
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
        if (discovered.length === 0) {
          return snapshots;
        }
        const existingOrigins = new Set<string>();
        for (const server of snapshots) {
          const parsed = parseStrictLoopbackUrl(server.baseUrl);
          if (parsed !== null) existingOrigins.add(parsed.origin);
        }
        const extra = discovered.filter((server) => {
          const parsed = parseStrictLoopbackUrl(server.baseUrl);
          return parsed === null || !existingOrigins.has(parsed.origin);
        });
        if (extra.length === 0) {
          return snapshots;
        }
        return [...snapshots, ...extra];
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
          const discoveredList = yield* Effect.promise((signal) =>
            discoverLoopbackInferenceServers({
              ollamaBaseUrl: defaultLoopbackOllamaUrl,
              fetchImpl,
              nowIso,
              signal,
            }),
          );
          const discovered = discoveredList.find((candidate) => candidate.id === input.serverId);
          if (discovered !== undefined && discovered.engine === "Ollama") {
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
          } else if (discovered !== undefined) {
            result = {
              unloaded: false,
              serverId: input.serverId,
              modelId: input.modelId,
              message: `${discovered.displayName} does not support remote model unloading.`,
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

        // Fresh-install / loopback auto-discovery: when no registered servers have models yet
        // (e.g. Ollama registered with 0 models while llama.cpp serves on :8080), auto-discover
        // ready loopback Ollama, llama.cpp, LM Studio, vLLM, or SGLang servers.
        if (
          allCandidates.length === 0 &&
          input.serverId === undefined &&
          defaultLoopbackOllamaUrl !== null
        ) {
          const discoveredList = yield* Effect.promise((signal) =>
            discoverLoopbackInferenceServers({
              ollamaBaseUrl: defaultLoopbackOllamaUrl,
              existingBaseUrls: allCandidates.map((c) => c.effectiveBaseUrl),
              fetchImpl,
              nowIso,
              signal,
            }),
          );
          for (const discovered of discoveredList) {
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
              if (server.engine === "Ollama") {
                const unloaded = yield* Effect.promise((signal) =>
                  unloadLoopbackOllamaModel({
                    baseUrl: candidate.effectiveBaseUrl,
                    modelId: model.id,
                    fetchImpl,
                    signal,
                  }),
                ).pipe(Effect.catchCause(() => Effect.succeed(false)));
                unloadedAfterRun = unloaded;
              }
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

    const MAX_IN_MEMORY_RUNS = 50;
    const runsMap = new Map<string, BenchmarkRunState>();
    const activeRunControllers = new Map<string, AbortController>();
    const runGenerationMap = new Map<string, number>();
    const runMetaMap = new Map<
      string,
      {
        readonly serverId?: InferenceServerId;
        readonly modelIds?: ReadonlyArray<string>;
        readonly maxModels: number;
        readonly autoApplyLanes: boolean;
      }
    >();

    const persistRunState = (state: BenchmarkRunState): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!runsMap.has(state.runId) && runsMap.size >= MAX_IN_MEMORY_RUNS) {
          const oldestKey = runsMap.keys().next().value;
          if (oldestKey !== undefined) runsMap.delete(oldestKey);
        }
        runsMap.set(state.runId, state);
        if (Option.isSome(benchmarkStoreOption)) {
          yield* benchmarkStoreOption.value.saveRun(state).pipe(Effect.ignoreCause);
        }
      });

    const loadRunState = (runId: string): Effect.Effect<BenchmarkRunState | null> =>
      Effect.gen(function* () {
        const cached = runsMap.get(runId);
        if (cached !== undefined) return cached;
        if (Option.isSome(benchmarkStoreOption)) {
          const fromDb = yield* benchmarkStoreOption.value
            .getRun(runId)
            .pipe(Effect.orElseSucceed(() => null));
          if (fromDb !== null) {
            runsMap.set(runId, fromDb);
            return fromDb;
          }
        }
        return null;
      });

    const resolveRunCandidates = (input: {
      readonly serverId?: InferenceServerId;
      readonly modelIds?: ReadonlyArray<string>;
      readonly maxModels: number;
    }) =>
      Effect.gen(function* () {
        const [snapshots, settingsOption] = yield* Effect.all(
          [registry.current, settingsService.getSettings.pipe(Effect.option)],
          { concurrency: "unbounded" },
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

        interface RunCandidate {
          readonly server: InferenceServerSnapshot;
          readonly model: InferenceServerSnapshot["models"][number];
          readonly effectiveBaseUrl: string;
          readonly chatCompletionsUrl: string | undefined;
          readonly autoDiscovered: boolean;
        }

        const allCandidates: Array<RunCandidate> = [];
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

        if (
          allCandidates.length === 0 &&
          input.serverId === undefined &&
          defaultLoopbackOllamaUrl !== null
        ) {
          const discoveredList = yield* Effect.promise((signal) =>
            discoverLoopbackInferenceServers({
              ollamaBaseUrl: defaultLoopbackOllamaUrl,
              existingBaseUrls: allCandidates.map((c) => c.effectiveBaseUrl),
              fetchImpl,
              nowIso,
              signal,
            }),
          );
          for (const discovered of discoveredList) {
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

        return [
          ...allCandidates.filter((c) => c.chatCompletionsUrl !== undefined),
          ...allCandidates.filter((c) => c.chatCompletionsUrl === undefined),
        ].slice(0, input.maxModels);
      });

    const executeRunBackground = (
      runId: string,
      controller: AbortController,
      generation: number,
      meta: {
        readonly serverId?: InferenceServerId;
        readonly modelIds?: ReadonlyArray<string>;
        readonly maxModels: number;
        readonly autoApplyLanes: boolean;
      },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const isCurrentGeneration = (): boolean => runGenerationMap.get(runId) === generation;
        const initialRun = yield* loadRunState(runId);
        if (initialRun === null || !isCurrentGeneration()) return;

        const candidates = yield* resolveRunCandidates(meta);
        const categories = initialRun.categories;

        const uniqueServers: Array<InferenceServerSnapshot> = [];
        const seenServerIds = new Set<string>();
        for (const c of candidates) {
          if (c.chatCompletionsUrl !== undefined && !seenServerIds.has(c.server.id)) {
            seenServerIds.add(c.server.id);
            uniqueServers.push(c.server);
          }
        }
        const preLoadedModels =
          uniqueServers.length > 0
            ? yield* queryLoadedModels(uniqueServers).pipe(
                Effect.timeoutOption(Duration.millis(500)),
                Effect.map((opt) => (Option.isSome(opt) ? opt.value : [])),
                Effect.orElseSucceed(() => [] as ReadonlyArray<LoadedLocalModel>),
              )
            : ([] as ReadonlyArray<LoadedLocalModel>);
        const preResidentKeys = new Set(
          preLoadedModels.map((entry) => `${entry.serverId}::${entry.modelId}`),
        );

        const entriesByKey = new Map<string, LocalModelBenchmarkEntry>();
        for (const existing of initialRun.entries) {
          entriesByKey.set(`${existing.serverId}::${existing.modelId}`, existing);
        }

        const visionByKey = new Map<string, boolean | undefined>();
        for (const candidate of candidates) {
          visionByKey.set(
            `${candidate.server.id}::${candidate.model.id}`,
            candidate.model.capabilities?.image?.supported,
          );
        }

        const recomputeAndFlush = (
          status: BenchmarkRunState["status"],
          completedAt: string | null = null,
        ) =>
          Effect.gen(function* () {
            if (!isCurrentGeneration()) return;
            const currentLatest = runsMap.get(runId) ?? initialRun;
            if (currentLatest.status === "stopped" && status !== "stopped") {
              return;
            }
            const rawList = [...entriesByKey.values()];
            const laneCandidates: ReadonlyArray<BenchmarkLaneCandidate> = rawList.map((e) => {
              const vision = visionByKey.get(`${e.serverId}::${e.modelId}`);
              return {
                serverId: e.serverId,
                modelId: e.modelId,
                status: e.status,
                ttftMs: e.ttftMs,
                tokensPerSecond: e.tokensPerSecond,
                ...(e.sizeBytes !== undefined ? { sizeBytes: e.sizeBytes } : {}),
                ...(vision !== undefined ? { vision } : {}),
                ...(e.categoryResults !== undefined ? { categoryResults: e.categoryResults } : {}),
              };
            });
            const recommendedLaneModels = computeRecommendedLaneModels(laneCandidates);
            const entries = rawList.map((entry, idx) => ({
              ...entry,
              recommendedLane: primaryRecommendedLaneForEntry(
                laneCandidates[idx]!,
                recommendedLaneModels,
              ),
            }));
            const completedModels = entries.filter((entry) => {
              if (entry.status === "skipped") return true;
              const doneCats = new Set((entry.categoryResults ?? []).map((r) => r.category));
              return categories.every((cat) => doneCats.has(cat));
            }).length;

            const nextState: BenchmarkRunState = {
              ...currentLatest,
              status,
              updatedAt: nowIso(),
              completedAt,
              totalModels: Math.max(candidates.length, currentLatest.totalModels),
              completedModels,
              entries,
              recommendedLaneModels,
            };
            yield* persistRunState(nextState);
          });

        yield* recomputeAndFlush("running", null);

        for (const candidate of candidates) {
          if (controller.signal.aborted) break;
          const key = `${candidate.server.id}::${candidate.model.id}`;
          const existingEntry = entriesByKey.get(key);
          const existingCatResults = existingEntry?.categoryResults ?? [];
          const completedCategorySet = new Set(existingCatResults.map((r) => r.category));
          const remainingCategories = categories.filter((c) => !completedCategorySet.has(c));

          if (
            existingEntry !== undefined &&
            (existingEntry.status === "skipped" || remainingCategories.length === 0)
          ) {
            continue;
          }

          const { server, model, chatCompletionsUrl } = candidate;
          const sizeBytes = nonNegativeInt(model.sizeBytes);
          const quantization = model.quantization?.trim() || undefined;
          const visionSupported = model.capabilities?.image?.supported;

          if (chatCompletionsUrl === undefined) {
            entriesByKey.set(key, {
              serverId: server.id,
              serverName: server.displayName,
              modelId: model.id,
              ...(server.engine !== undefined ? { engine: server.engine } : {}),
              ...(sizeBytes !== undefined ? { sizeBytes } : {}),
              ...(quantization !== undefined ? { quantization } : {}),
              status: "skipped",
              ttftMs: null,
              tokensPerSecond: null,
              totalMs: 0,
              outputTokens: 0,
              recommendedLane: null,
              unloadedAfterRun: false,
              categoryResults: [],
              overallScore: null,
              error:
                "Skipped: benchmark only runs on credential-free loopback servers (127.0.0.1, localhost, ::1) to guarantee $0 local cost.",
            });
            yield* recomputeAndFlush("running", null);
            continue;
          }

          const wasPreResident = preResidentKeys.has(key);
          let unloadedAfterRun = false;
          const unloadCandidate: Effect.Effect<void> = Effect.gen(function* () {
            if (wasPreResident) return;
            if (
              Option.isSome(admissionOption) &&
              admissionOption.value.getQueueStats !== undefined
            ) {
              const stats = yield* admissionOption.value
                .getQueueStats(server.id)
                .pipe(Effect.orElseSucceed(() => null));
              if (stats !== null && stats.interactiveCount > 0) return;
            }
            if (candidate.autoDiscovered) {
              if (server.engine === "Ollama") {
                unloadedAfterRun = yield* Effect.promise((sig) =>
                  unloadLoopbackOllamaModel({
                    baseUrl: candidate.effectiveBaseUrl,
                    modelId: model.id,
                    fetchImpl,
                    signal: sig,
                  }),
                ).pipe(Effect.catchCause(() => Effect.succeed(false)));
              }
            } else {
              const res = yield* registry
                .unloadModel(server.id, model.id)
                .pipe(Effect.catchCause(() => Effect.succeed({ unloaded: false })));
              unloadedAfterRun = res.unloaded;
            }
          });

          const categoryResults: Array<BenchmarkCategoryResult> = [...existingCatResults];
          let ttftMs: number | null = existingEntry?.ttftMs ?? null;
          let tokensPerSecond: number | null = existingEntry?.tokensPerSecond ?? null;
          let totalMs = existingEntry?.totalMs ?? 0;
          let outputTokens = existingEntry?.outputTokens ?? 0;

          const runCategoriesForModel = Effect.gen(function* () {
            for (const category of remainingCategories) {
              if (controller.signal.aborted) break;
              const categoryTimeoutMs =
                category === "coding" || category === "tools" || category === "long_doc"
                  ? Math.max(
                      benchmarkTimeoutMs,
                      tokensPerSecond !== null && tokensPerSecond < 12 ? 150_000 : 90_000,
                    )
                  : benchmarkTimeoutMs;
              const catOutcome = yield* Effect.promise((fiberSignal) => {
                const combined = AbortSignal.any([controller.signal, fiberSignal]);
                return runCategoryBenchmark({
                  category,
                  url: chatCompletionsUrl,
                  modelId: model.id,
                  visionSupported,
                  fetchImpl,
                  signal: combined,
                  nowMs,
                });
              }).pipe(
                Effect.timeoutOption(Duration.millis(categoryTimeoutMs)),
                Effect.map((opt) =>
                  Option.isSome(opt)
                    ? opt.value
                    : {
                        result: {
                          category,
                          status: "error" as const,
                          score: null,
                          durationMs: categoryTimeoutMs,
                          tokensPerSecond: null,
                          ttftMs: null,
                          detail: `Category timed out after ${Math.max(1, Math.round(categoryTimeoutMs / 1000))}s.`,
                        },
                      },
                ),
              );

              if (controller.signal.aborted) break;
              categoryResults.push(catOutcome.result);
              totalMs = round1(totalMs + catOutcome.result.durationMs);
              if (catOutcome.speedAttempt !== undefined) {
                if (catOutcome.speedAttempt.ttftMs !== null)
                  ttftMs = catOutcome.speedAttempt.ttftMs;
                if (catOutcome.speedAttempt.tokensPerSecond !== null) {
                  tokensPerSecond = catOutcome.speedAttempt.tokensPerSecond;
                }
                outputTokens += catOutcome.speedAttempt.outputTokens;
              } else if (tokensPerSecond === null && catOutcome.result.tokensPerSecond !== null) {
                tokensPerSecond = catOutcome.result.tokensPerSecond;
              }

              const anyOk = categoryResults.some((r) => r.status === "ok");
              const overallScore = computeOverallCategoryScore(categoryResults);
              entriesByKey.set(key, {
                serverId: server.id,
                serverName: server.displayName,
                modelId: model.id,
                ...(server.engine !== undefined ? { engine: server.engine } : {}),
                ...(sizeBytes !== undefined ? { sizeBytes } : {}),
                ...(quantization !== undefined ? { quantization } : {}),
                status: anyOk ? "ok" : "error",
                ttftMs,
                tokensPerSecond,
                totalMs,
                outputTokens,
                recommendedLane: null,
                unloadedAfterRun: false,
                categoryResults: [...categoryResults],
                overallScore,
              });
              yield* recomputeAndFlush("running", null);
            }
          }).pipe(Effect.ensuring(unloadCandidate));

          if (Option.isSome(admissionOption)) {
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* admissionOption.value.admit({
                  serverId: server.id,
                  purpose: "background",
                });
                yield* runCategoriesForModel;
              }),
            ).pipe(Effect.ignoreCause);
          } else {
            yield* runCategoriesForModel;
          }

          if (entriesByKey.has(key)) {
            const currentEntry = entriesByKey.get(key)!;
            entriesByKey.set(key, {
              ...currentEntry,
              unloadedAfterRun,
            });
            yield* recomputeAndFlush(controller.signal.aborted ? "stopped" : "running", null);
          }
        }

        const wasStopped = controller.signal.aborted || runsMap.get(runId)?.status === "stopped";
        if (activeRunControllers.get(runId) === controller) {
          activeRunControllers.delete(runId);
        }
        if (!isCurrentGeneration()) {
          return;
        }

        if (wasStopped) {
          yield* recomputeAndFlush("stopped", null);
        } else {
          yield* recomputeAndFlush("completed", nowIso());
          const finalRun = runsMap.get(runId);
          if (
            meta.autoApplyLanes &&
            finalRun !== undefined &&
            Object.keys(finalRun.recommendedLaneModels).length > 0
          ) {
            yield* updatePolicy({
              enabled: true,
              mode: "auto-jev",
              laneModels: finalRun.recommendedLaneModels,
            }).pipe(Effect.ignoreCause);
          }
        }
        yield* invalidateResidencyCaches;
      }).pipe(Effect.ignoreCause);

    const startBenchmarkRun = (
      input: StartBenchmarkRunInput,
    ): Effect.Effect<BenchmarkRunState, TaskRoutingError> =>
      Effect.gen(function* () {
        const maxModels = Math.max(
          MIN_BENCHMARK_MAX_MODELS,
          Math.min(
            MAX_BENCHMARK_MAX_MODELS,
            Math.floor(input.maxModels ?? DEFAULT_BENCHMARK_MAX_MODELS),
          ),
        );
        const categories =
          input.categories !== undefined && input.categories.length > 0
            ? [...input.categories]
            : [...BENCHMARK_CATEGORIES];
        const meta = {
          ...(input.serverId !== undefined ? { serverId: input.serverId } : {}),
          ...(input.modelIds !== undefined ? { modelIds: input.modelIds } : {}),
          maxModels,
          autoApplyLanes: input.autoApplyLanes === true,
        };
        const candidates = yield* resolveRunCandidates(meta);
        const now = nowIso();
        const hostname = NodeOS.hostname().trim() || "this-computer";
        const runId = `bench-${NodeCrypto.randomUUID().slice(0, 12)}`;
        const state: BenchmarkRunState = {
          runId,
          computerId: input.computerId?.trim() || hostname,
          computerLabel: input.computerLabel?.trim() || hostname,
          status: candidates.length === 0 ? "completed" : "running",
          startedAt: now,
          updatedAt: now,
          completedAt: candidates.length === 0 ? now : null,
          categories,
          totalModels: candidates.length,
          completedModels: 0,
          entries: [],
          recommendedLaneModels: {},
        };
        runMetaMap.set(runId, meta);
        yield* persistRunState(state);

        if (candidates.length > 0) {
          const generation = (runGenerationMap.get(runId) ?? 0) + 1;
          runGenerationMap.set(runId, generation);
          const controller = new AbortController();
          activeRunControllers.set(runId, controller);
          yield* executeRunBackground(runId, controller, generation, meta).pipe(Effect.forkDetach);
        }
        return state;
      });

    const stopBenchmarkRun = (
      input: BenchmarkRunIdInput,
    ): Effect.Effect<BenchmarkRunState, TaskRoutingError> =>
      Effect.gen(function* () {
        const existing = yield* loadRunState(input.runId);
        if (existing === null) {
          return yield* new TaskRoutingError({
            code: "benchmark_run_not_found",
            message: `Benchmark run "${input.runId}" was not found.`,
          });
        }
        const controller = activeRunControllers.get(input.runId);
        if (controller !== undefined) {
          controller.abort();
          activeRunControllers.delete(input.runId);
        }
        if (existing.status === "completed") {
          return existing;
        }
        const stopped: BenchmarkRunState = {
          ...existing,
          status: "stopped",
          updatedAt: nowIso(),
        };
        yield* persistRunState(stopped);
        return stopped;
      });

    const resumeBenchmarkRun = (
      input: BenchmarkRunIdInput,
    ): Effect.Effect<BenchmarkRunState, TaskRoutingError> =>
      Effect.gen(function* () {
        const existing = yield* loadRunState(input.runId);
        if (existing === null) {
          return yield* new TaskRoutingError({
            code: "benchmark_run_not_found",
            message: `Benchmark run "${input.runId}" was not found.`,
          });
        }
        if (existing.status === "completed") {
          return existing;
        }
        const running: BenchmarkRunState = {
          ...existing,
          status: "running",
          updatedAt: nowIso(),
          completedAt: null,
        };
        yield* persistRunState(running);

        if (!activeRunControllers.has(input.runId)) {
          const generation = (runGenerationMap.get(input.runId) ?? 0) + 1;
          runGenerationMap.set(input.runId, generation);
          const controller = new AbortController();
          activeRunControllers.set(input.runId, controller);
          const meta = runMetaMap.get(input.runId) ?? {
            maxModels: Math.max(DEFAULT_BENCHMARK_MAX_MODELS, existing.totalModels || 6),
            autoApplyLanes: false,
          };
          yield* executeRunBackground(input.runId, controller, generation, meta).pipe(
            Effect.forkDetach,
          );
        }
        return running;
      });

    const listBenchmarkHistory = (
      input: ListBenchmarkHistoryInput,
    ): Effect.Effect<ListBenchmarkHistoryResult, TaskRoutingError> =>
      Effect.gen(function* () {
        if (Option.isSome(benchmarkStoreOption)) {
          const runs = yield* benchmarkStoreOption.value
            .listByComputer({
              ...(input.computerId !== undefined ? { computerId: input.computerId } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new TaskRoutingError({
                    code: "benchmark_history_error",
                    message: err.message,
                  }),
              ),
            );
          // Merge any fresher in-memory state for active runs
          const merged = runs.map((row) => runsMap.get(row.runId) ?? row);
          return { runs: merged };
        }
        const limit = Math.max(1, Math.min(100, input.limit ?? 20));
        const filtered = [...runsMap.values()]
          .filter((run) => input.computerId === undefined || run.computerId === input.computerId)
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit);
        return { runs: filtered };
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
      startBenchmarkRun,
      stopBenchmarkRun,
      resumeBenchmarkRun,
      listBenchmarkHistory,
    });
  });

export const layer = Layer.effect(LocalComputeTelemetry, makeWith());
