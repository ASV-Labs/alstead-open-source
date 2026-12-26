/**
 * RuntimeProbeAdapter — provider-agnostic runtime capability & separated hardware telemetry probe.
 *
 * Isolates all engine-specific probes (Ollama `/api/ps` + `/api/show`, llama.cpp `/props` +
 * `/slots`, generic OpenAI-compatible `/models`) away from Persistent Mode's core execution engine.
 *
 * Telemetry discipline:
 * - Never conflates Workshop process RSS with inference runtime memory or loaded model memory.
 * - Distinguishes actual runtime-allocated `servedContextWindow` from advertised `trainedContextWindow`.
 * - Explicitly marks any unobservable value `null` (unavailable) rather than fabricating estimates.
 *
 * @module persistent/RuntimeProbeAdapter
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off globalTimers:off preferSchemaOverJson:off
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import type { PersistentHardwareTelemetry } from "@alstead/contracts";
import { IsoDateTime } from "@alstead/contracts";

import type { HostResourceCheckSnapshot } from "./PersistentResourceGuard.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export interface RuntimeModelProbe {
  readonly runtimeEngine: PersistentHardwareTelemetry["runtimeEngine"];
  readonly model: string;
  readonly modelVersionTag: string;
  readonly servedContextWindow: number | null;
  readonly advertisedContextWindow: number | null;
  readonly quantization: string | null;
  readonly parameterSize: string | null;
  readonly loadedModelMemoryBytes: number | null;
  readonly loadedModelVramBytes: number | null;
  readonly inferenceRuntimeMemoryBytes: number | null;
  readonly kvCacheBytesPerToken: number | null;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 2_000,
): Promise<{ readonly ok: boolean; readonly data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) return { ok: false, data: null };
    return { ok: true, data: await res.json() };
  } catch {
    return { ok: false, data: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes an OpenAI-compatible endpoint to discover its runtime engine, actual served context
 * window, advertised trained context window, and loaded model memory (when locally observable).
 * Safe on commercial endpoints: only touches engine-specific paths on loopback/root origins.
 */
export async function probeRuntimeMetadata(input: {
  readonly endpointBaseUrl: string;
  readonly model: string;
  readonly apiKey?: string | undefined;
  readonly registryServedContextWindow?: number | undefined;
  readonly registryAdvertisedContextWindow?: number | undefined;
  readonly registryKvCacheBytesPerToken?: number | undefined;
  readonly registryQuantization?: string | undefined;
}): Promise<RuntimeModelProbe> {
  const headers: Record<string, string> = {};
  if (input.apiKey) headers.authorization = `Bearer ${input.apiKey}`;

  let origin: string | null = null;
  let isLoopback = false;
  try {
    const parsed = new URL(input.endpointBaseUrl);
    origin = parsed.origin;
    const host = parsed.hostname.toLowerCase();
    isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    origin = null;
  }

  let runtimeEngine: RuntimeModelProbe["runtimeEngine"] = "openai_compatible";
  let servedContextWindow: number | null = input.registryServedContextWindow ?? null;
  let advertisedContextWindow: number | null = input.registryAdvertisedContextWindow ?? null;
  let quantization: string | null = input.registryQuantization ?? null;
  let parameterSize: string | null = null;
  let modelVersionTag = `${input.endpointBaseUrl}#${input.model}`;
  let loadedModelMemoryBytes: number | null = null;
  let loadedModelVramBytes: number | null = null;
  let inferenceRuntimeMemoryBytes: number | null = null;

  if (origin && isLoopback) {
    // 1. Try llama.cpp `/props` (native llama-server)
    const propsRes = await fetchJsonWithTimeout(`${origin}/props`, { method: "GET", headers });
    if (propsRes.ok && propsRes.data && typeof propsRes.data === "object") {
      const props = propsRes.data as {
        default_generation_settings?: { n_ctx?: number };
        model_alias?: string;
        model_path?: string;
        total_slots?: number;
      };
      if (props.default_generation_settings?.n_ctx || props.model_path || props.total_slots) {
        runtimeEngine = "llama.cpp";
        if (typeof props.default_generation_settings?.n_ctx === "number") {
          servedContextWindow = props.default_generation_settings.n_ctx;
        }
        modelVersionTag = `llama.cpp:${props.model_alias ?? props.model_path ?? input.model}`;
        // Best-effort process RSS for local llama-server (never fails if unavailable)
        inferenceRuntimeMemoryBytes = await readProcessRssByName("llama-server");
        return {
          runtimeEngine,
          model: input.model,
          modelVersionTag,
          servedContextWindow,
          advertisedContextWindow,
          quantization,
          parameterSize,
          loadedModelMemoryBytes: inferenceRuntimeMemoryBytes,
          loadedModelVramBytes: null,
          inferenceRuntimeMemoryBytes,
          kvCacheBytesPerToken: input.registryKvCacheBytesPerToken ?? null,
        };
      }
    }

    // 2. Try Ollama `/api/ps` (actual served context + loaded RAM/VRAM) & `/api/show` (advertised context)
    const [psRes, showRes] = await Promise.all([
      fetchJsonWithTimeout(`${origin}/api/ps`, { method: "GET", headers }),
      fetchJsonWithTimeout(`${origin}/api/show`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ name: input.model }),
      }),
    ]);

    if (psRes.ok && psRes.data && typeof psRes.data === "object") {
      const ps = psRes.data as {
        models?: ReadonlyArray<{
          name?: string;
          model?: string;
          size?: number;
          size_vram?: number;
          context_length?: number;
          digest?: string;
        }>;
      };
      if (Array.isArray(ps.models)) {
        runtimeEngine = "ollama";
        const totalLoaded = ps.models.reduce(
          (acc, m) => acc + (typeof m.size === "number" ? m.size : 0),
          0,
        );
        if (totalLoaded > 0) inferenceRuntimeMemoryBytes = totalLoaded;
        const matched = ps.models.find((m) => m.name === input.model || m.model === input.model);
        if (matched) {
          if (typeof matched.context_length === "number" && matched.context_length > 0) {
            servedContextWindow = matched.context_length;
          }
          if (typeof matched.size === "number") loadedModelMemoryBytes = matched.size;
          if (typeof matched.size_vram === "number") loadedModelVramBytes = matched.size_vram;
          if (typeof matched.digest === "string" && matched.digest.length > 0) {
            modelVersionTag = `${input.model}@${matched.digest.slice(0, 16)}`;
          }
        }
      }
    }

    if (showRes.ok && showRes.data && typeof showRes.data === "object") {
      runtimeEngine = "ollama";
      const show = showRes.data as {
        details?: { parameter_size?: string; quantization_level?: string };
        model_info?: Record<string, unknown>;
        modified_at?: string;
      };
      if (show.details?.quantization_level) quantization = show.details.quantization_level;
      if (show.details?.parameter_size) parameterSize = show.details.parameter_size;
      if (show.model_info) {
        for (const [k, v] of Object.entries(show.model_info)) {
          if (k.endsWith(".context_length") && typeof v === "number" && v > 0) {
            advertisedContextWindow = v;
            break;
          }
        }
      }
      if (
        typeof show.modified_at === "string" &&
        modelVersionTag === `${input.endpointBaseUrl}#${input.model}`
      ) {
        modelVersionTag = `${input.model}@${show.modified_at}`;
      }
    }
  }

  return {
    runtimeEngine,
    model: input.model,
    modelVersionTag,
    servedContextWindow,
    advertisedContextWindow,
    quantization,
    parameterSize,
    loadedModelMemoryBytes,
    loadedModelVramBytes,
    inferenceRuntimeMemoryBytes,
    kvCacheBytesPerToken: input.registryKvCacheBytesPerToken ?? null,
  };
}

/** Parses macOS `sysctl vm.swapusage` output into used swap bytes, or null when unavailable. */
export function parseMacSysctlSwapBytes(raw: string): number | null {
  const match = /used\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGTP]?)/i.exec(raw);
  if (!match) return null;
  const val = Number.parseFloat(match[1]!);
  if (!Number.isFinite(val)) return null;
  const unit = (match[2] ?? "M").toUpperCase();
  const mult =
    unit === "K" ? 1024 : unit === "G" ? 1024 ** 3 : unit === "T" ? 1024 ** 4 : 1024 ** 2;
  return Math.round(val * mult);
}

async function readSwapUsedBytes(platform: string): Promise<number | null> {
  if (platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync("/usr/sbin/sysctl", ["vm.swapusage"], {
      timeout: 1_500,
    });
    return parseMacSysctlSwapBytes(stdout);
  } catch {
    return null;
  }
}

async function readProcessRssByName(processName: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-ax", "-o", "rss=,comm="], {
      timeout: 1_500,
    });
    let totalKb = 0;
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      if (m[2]!.includes(processName)) {
        totalKb += Number.parseInt(m[1]!, 10) || 0;
      }
    }
    return totalKb > 0 ? totalKb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Captures separated Workshop-vs-Inference-vs-System hardware telemetry for a single iteration.
 * Unobservable metrics are returned explicitly as `null` / `"unknown"`.
 */
export async function captureSeparatedHardwareTelemetry(input: {
  readonly probe: RuntimeModelProbe;
  readonly resourceSnapshot: HostResourceCheckSnapshot;
  readonly platform: string;
  readonly modelLoadEventsObserved: number;
  readonly nowIso: string;
}): Promise<PersistentHardwareTelemetry> {
  const workshopProcessRssBytes = NodeProcess.memoryUsage().rss;
  const swapUsedBytes = await readSwapUsedBytes(input.platform);
  const kvCacheEstimatedBytes =
    input.probe.kvCacheBytesPerToken !== null && input.probe.servedContextWindow !== null
      ? Math.round(input.probe.kvCacheBytesPerToken * input.probe.servedContextWindow)
      : null;

  return {
    capturedAt: IsoDateTime.make(input.nowIso),
    runtimeEngine: input.probe.runtimeEngine,
    workshopProcessRssBytes,
    inferenceRuntimeMemoryBytes: input.probe.inferenceRuntimeMemoryBytes,
    loadedModelMemoryBytes: input.probe.loadedModelMemoryBytes,
    loadedModelVramBytes: input.probe.loadedModelVramBytes,
    kvCacheEstimatedBytes,
    systemMemoryPressure: input.resourceSnapshot.memoryPressure,
    swapUsedBytes,
    thermalState: input.resourceSnapshot.thermalState,
    batteryOnBattery: input.resourceSnapshot.battery.onBattery,
    batteryPercent: input.resourceSnapshot.battery.percent,
    modelLoadEventsObserved: input.modelLoadEventsObserved,
  };
}
