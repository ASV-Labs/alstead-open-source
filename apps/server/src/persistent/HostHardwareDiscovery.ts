/**
 * HostHardwareDiscovery — hardware-agnostic host, runtime, and model characterization discovery.
 *
 * Designed to run dynamically on ANY host (M-series MacBook Pro, Mac mini, Linux workstation, etc.)
 * without hardcoding RAM size, GPU count, or model families.
 *
 * Distinguishes:
 * - Installed unified/system memory vs. currently available memory & swap usage
 * - Native vs. containerized local inference runtimes
 * - Dense vs. Mixture-of-Experts (MoE) architecture, total vs. active parameters, quantization,
 *   weight memory, advertised vs. served context window, and existing loaded-model commitments
 *
 * Never downloads weights or mutates permanent runtime configuration.
 *
 * @module persistent/HostHardwareDiscovery
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off globalTimers:off preferSchemaOverJson:off
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import {
  IsoDateTime,
  type PersistentHostHardwareProfile,
  type PersistentHostMemoryBreakdown,
  type PersistentModelArchitectureKind,
  type PersistentModelCharacterization,
} from "@alstead/contracts";

import { parseMacSysctlSwapBytes } from "./RuntimeProbeAdapter.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

/**
 * Pure parser for macOS `vm_stat` + `memory_pressure -Q` output.
 * Distinguishes free, inactive, speculative, purgeable, file-backed (reclaimable cache),
 * anonymous app memory, active, wired, and compressed pages so memory admission does NOT
 * rely solely on Node `os.freemem()` (which excludes tens of GiB of reclaimable file cache).
 */
export function parseMacVmStatBreakdown(input: {
  readonly vmStatStdout: string;
  readonly totalMemoryBytes: number;
  readonly osFreeBytes: number;
  readonly memoryPressureStdout?: string | undefined;
}): PersistentHostMemoryBreakdown {
  const fallback: PersistentHostMemoryBreakdown = {
    osFreeBytes: Math.max(0, Math.round(input.osFreeBytes)),
    activeBytes: null,
    inactiveBytes: null,
    speculativeBytes: null,
    purgeableBytes: null,
    wiredBytes: null,
    compressedBytes: null,
    fileBackedBytes: null,
    anonymousAppBytes: null,
    reclaimableBytes: null,
    usableAvailableBytes: Math.max(0, Math.round(input.osFreeBytes)),
    nonReclaimableUsedBytes: Math.max(
      0,
      Math.round(input.totalMemoryBytes - Math.max(0, input.osFreeBytes)),
    ),
    macMemoryPressureFreePercent: null,
    accountingMethod: "os.freemem_fallback",
  };
  if (
    !input.vmStatStdout.trim() ||
    !Number.isFinite(input.totalMemoryBytes) ||
    input.totalMemoryBytes <= 0
  ) {
    return fallback;
  }
  const pageSizeMatch = /page size of\s+(\d+)\s+bytes/i.exec(input.vmStatStdout);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16_384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return fallback;

  const readPages = (label: string): number | null => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`^${escaped}:\\s+(\\d+)\\.?\\s*$`, "mi").exec(input.vmStatStdout);
    if (!m) return null;
    const val = Number(m[1]);
    return Number.isFinite(val) ? val : null;
  };

  const toBytes = (p: number | null): number | null =>
    p === null ? null : Math.round(p * pageSize);

  const freePages = readPages("Pages free");
  const activePages = readPages("Pages active");
  const inactivePages = readPages("Pages inactive");
  const speculativePages = readPages("Pages speculative");
  const wiredPages = readPages("Pages wired down");
  const purgeablePages = readPages("Pages purgeable");
  const compressedPages = readPages("Pages occupied by compressor") ?? 0;
  const fileBackedPages = readPages("File-backed pages");
  const anonymousPages = readPages("Anonymous pages");

  if (freePages === null && activePages === null && wiredPages === null) return fallback;

  const freeBytes = toBytes(freePages) ?? Math.max(0, Math.round(input.osFreeBytes));
  const activeBytes = toBytes(activePages);
  const inactiveBytes = toBytes(inactivePages);
  const speculativeBytes = toBytes(speculativePages);
  const wiredBytes = toBytes(wiredPages);
  const purgeableBytes = toBytes(purgeablePages);
  const compressedBytes = toBytes(compressedPages);
  const fileBackedBytes = toBytes(fileBackedPages);
  const anonymousAppBytes = toBytes(anonymousPages);

  // Activity Monitor "Memory Used" formula: (Anonymous - Purgeable) + Wired + Compressor
  // Reclaimable cache = File-backed + Purgeable + Speculative.
  let nonReclaimableUsedBytes: number;
  let reclaimableBytes: number;
  let accountingMethod: string;

  if (anonymousAppBytes !== null && wiredBytes !== null) {
    const appNet = Math.max(0, anonymousAppBytes - (purgeableBytes ?? 0));
    nonReclaimableUsedBytes = Math.min(
      input.totalMemoryBytes,
      appNet + wiredBytes + (compressedBytes ?? 0),
    );
    reclaimableBytes = (fileBackedBytes ?? 0) + (purgeableBytes ?? 0) + (speculativeBytes ?? 0);
    accountingMethod = "macos_vm_stat_activity_monitor(anon-purgeable+wired+compressed)";
  } else {
    nonReclaimableUsedBytes = Math.min(
      input.totalMemoryBytes,
      (activeBytes ?? 0) + (wiredBytes ?? 0) + (compressedBytes ?? 0),
    );
    reclaimableBytes = (inactiveBytes ?? 0) + (speculativeBytes ?? 0) + (purgeableBytes ?? 0);
    accountingMethod = "macos_vm_stat_active_wired_compressed";
  }

  const usableAvailableBytes = Math.max(
    0,
    Math.round(input.totalMemoryBytes - nonReclaimableUsedBytes),
  );

  let macMemoryPressureFreePercent: number | null = null;
  if (input.memoryPressureStdout) {
    const pm = /free percentage:\s*(\d+)%/i.exec(input.memoryPressureStdout);
    if (pm) {
      const pct = Number(pm[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) macMemoryPressureFreePercent = pct;
    }
  }

  return {
    osFreeBytes: freeBytes,
    activeBytes,
    inactiveBytes,
    speculativeBytes,
    purgeableBytes,
    wiredBytes,
    compressedBytes,
    fileBackedBytes,
    anonymousAppBytes,
    reclaimableBytes,
    usableAvailableBytes,
    nonReclaimableUsedBytes,
    macMemoryPressureFreePercent,
    accountingMethod,
  };
}

/** Reads accurate host memory + swap + pressure (never relying solely on `os.freemem()` on macOS). */
export async function readAccurateHostMemorySnapshot(platform: string): Promise<{
  readonly installedMemoryBytes: number;
  readonly usedSystemMemoryBytes: number;
  readonly usableAvailableBytes: number;
  readonly swapUsedBytes: number | null;
  readonly memoryPressure: "normal" | "warn" | "critical" | "unknown";
  readonly breakdown: PersistentHostMemoryBreakdown;
}> {
  const installedMemoryBytes = NodeOS.totalmem();
  const osFreeBytes = NodeOS.freemem();

  if (platform !== "darwin") {
    const usedSystemMemoryBytes = Math.max(0, installedMemoryBytes - osFreeBytes);
    const ratio = installedMemoryBytes > 0 ? usedSystemMemoryBytes / installedMemoryBytes : 0;
    const memoryPressure: "normal" | "warn" | "critical" =
      ratio >= 0.9 ? "critical" : ratio >= 0.75 ? "warn" : "normal";
    return {
      installedMemoryBytes,
      usedSystemMemoryBytes,
      usableAvailableBytes: osFreeBytes,
      swapUsedBytes: null,
      memoryPressure,
      breakdown: {
        osFreeBytes,
        activeBytes: null,
        inactiveBytes: null,
        speculativeBytes: null,
        purgeableBytes: null,
        wiredBytes: null,
        compressedBytes: null,
        fileBackedBytes: null,
        anonymousAppBytes: null,
        reclaimableBytes: null,
        usableAvailableBytes: osFreeBytes,
        nonReclaimableUsedBytes: usedSystemMemoryBytes,
        macMemoryPressureFreePercent: null,
        accountingMethod: "os.freemem_non_darwin",
      },
    };
  }

  const [vmStatOut, swapOut, pressureOut] = await Promise.all([
    execFileAsync("/usr/bin/vm_stat", [], { timeout: 1_500 })
      .then((r) => r.stdout)
      .catch(() => ""),
    execFileAsync("/usr/sbin/sysctl", ["vm.swapusage"], { timeout: 1_500 })
      .then((r) => r.stdout)
      .catch(() => ""),
    execFileAsync("/usr/bin/memory_pressure", ["-Q"], { timeout: 1_500 })
      .then((r) => r.stdout)
      .catch(() => ""),
  ]);

  const breakdown = parseMacVmStatBreakdown({
    vmStatStdout: vmStatOut,
    totalMemoryBytes: installedMemoryBytes,
    osFreeBytes,
    memoryPressureStdout: pressureOut,
  });
  const swapUsedBytes = parseMacSysctlSwapBytes(swapOut);

  let memoryPressure: "normal" | "warn" | "critical" | "unknown" = "unknown";
  if (breakdown.macMemoryPressureFreePercent !== null) {
    memoryPressure =
      breakdown.macMemoryPressureFreePercent <= 10
        ? "critical"
        : breakdown.macMemoryPressureFreePercent <= 25
          ? "warn"
          : "normal";
  } else if (installedMemoryBytes > 0) {
    const ratio = breakdown.nonReclaimableUsedBytes / installedMemoryBytes;
    memoryPressure = ratio >= 0.9 ? "critical" : ratio >= 0.75 ? "warn" : "normal";
  }

  return {
    installedMemoryBytes,
    usedSystemMemoryBytes: breakdown.nonReclaimableUsedBytes,
    usableAvailableBytes: breakdown.usableAvailableBytes,
    swapUsedBytes,
    memoryPressure,
    breakdown,
  };
}

/** Classifies a parameter string (e.g. "30.5B", "70B", "120B") into standardized benchmark bands. */
export function classifyModelSizeBand(
  totalParams: string | null,
): PersistentModelCharacterization["sizeClass"] {
  if (!totalParams) return "unknown";
  const m = /([0-9]+(?:\.[0-9]+)?)\s*([BM])/i.exec(totalParams);
  if (!m) return "unknown";
  const value = Number.parseFloat(m[1]!);
  if (!Number.isFinite(value)) return "unknown";
  const billions = m[2]!.toUpperCase() === "M" ? value / 1_000 : value;
  if (billions < 15) return "under_15b";
  if (billions <= 40) return "15b_to_40b";
  if (billions <= 90) return "40b_to_90b";
  if (billions <= 130) return "90b_to_130b";
  return "over_130b";
}

/**
 * Pure parser extracting architecture kind (dense vs MoE), expert counts, active parameters,
 * advertised context window, and rough KV-cache estimate from Ollama `/api/show` or GGUF metadata.
 */
export function characterizeModelFromMetadata(input: {
  readonly modelId: string;
  readonly digest?: string | null | undefined;
  readonly runtimeEngine: PersistentModelCharacterization["runtimeEngine"];
  readonly deploymentKind: PersistentModelCharacterization["deploymentKind"];
  readonly weightMemoryBytes?: number | null | undefined;
  readonly loadedMemoryBytes?: number | null | undefined;
  readonly loadedVramBytes?: number | null | undefined;
  readonly servedContextWindow?: number | null | undefined;
  readonly parametersText?: string | null | undefined;
  readonly tensors?:
    | ReadonlyArray<{
        readonly name: string;
        readonly type: string;
        readonly shape: ReadonlyArray<number>;
      }>
    | undefined;
  readonly details?: {
    readonly family?: string | undefined;
    readonly families?: ReadonlyArray<string> | undefined;
    readonly parameter_size?: string | undefined;
    readonly quantization_level?: string | undefined;
  };
  readonly modelInfo?: Record<string, unknown> | undefined;
}): PersistentModelCharacterization {
  const family = input.details?.family ?? input.details?.families?.[0] ?? null;
  const totalParameters = input.details?.parameter_size ?? null;
  const quantization = input.details?.quantization_level ?? null;

  let modelfileNumCtx: number | null = null;
  if (input.parametersText) {
    const ctxMatch = /num_ctx\s+(\d+)/i.exec(input.parametersText);
    if (ctxMatch) {
      const parsed = Number.parseInt(ctxMatch[1]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) modelfileNumCtx = parsed;
    }
  }

  let derivedTensorParamCount: number | null = null;
  let pleParamCount: number | null = null;
  let backboneParamCount: number | null = null;
  let quantBreakdown: Record<string, number> | null = null;
  if (Array.isArray(input.tensors) && input.tensors.length > 0) {
    let totalElems = 0;
    let pleElems = 0;
    const byQuant: Record<string, number> = {};
    for (const t of input.tensors) {
      const elems = (t.shape ?? []).reduce((a: number, b: number) => a * b, 1);
      totalElems += elems;
      byQuant[t.type] = (byQuant[t.type] ?? 0) + elems;
      if (t.name.includes("per_layer")) pleElems += elems;
    }
    derivedTensorParamCount = totalElems;
    pleParamCount = pleElems;
    backboneParamCount = Math.max(0, totalElems - pleElems);
    if (totalElems > 0) {
      quantBreakdown = Object.fromEntries(
        Object.entries(byQuant).map(([k, v]) => [k, Number(((100 * v) / totalElems).toFixed(1))]),
      );
    }
  }

  let advertisedContextWindow: number | null = null;
  let expertCount: number | null = null;
  let activeExpertCount: number | null = null;
  let blockCount: number | null = null;
  let kvHeadCount: number | null = null;
  let headDim: number | null = null;

  if (input.modelInfo) {
    for (const [k, v] of Object.entries(input.modelInfo)) {
      if (typeof v !== "number") continue;
      if (k.endsWith(".context_length") && v > 0) advertisedContextWindow = v;
      if (k.endsWith(".expert_count") && v > 0) expertCount = v;
      if (k.endsWith(".expert_used_count") && v > 0) activeExpertCount = v;
      if (k.endsWith(".block_count") && v > 0) blockCount = v;
      if (k.endsWith(".attention.head_count_kv") && v > 0) kvHeadCount = v;
      if ((k.endsWith(".attention.key_length") || k.endsWith(".attention.value_length")) && v > 0) {
        headDim = v;
      }
    }
  }

  const lowerId = input.modelId.toLowerCase();
  const lowerFamily = (family ?? "").toLowerCase();
  const looksMoE =
    (expertCount !== null && expertCount > 1) ||
    lowerFamily.includes("moe") ||
    /(?:^|[-_/:])a\d+(?:\.\d+)?b(?:$|[-_/:])|mixtral|deepseek|qwen3moe|qwen35moe/i.test(
      `${lowerId} ${lowerFamily}`,
    );

  let architectureKind: PersistentModelArchitectureKind = "unknown";
  if (looksMoE) {
    architectureKind = "moe";
  } else if (family !== null || totalParameters !== null) {
    architectureKind = "dense";
  }

  // Extract explicit active parameters if present in name (e.g., Qwen3-30B-A3B -> "3B") or dense == total
  let activeParameters: string | null = null;
  if (architectureKind === "dense") {
    activeParameters = totalParameters;
  } else if (architectureKind === "moe") {
    const activeMatch = /[-_/]a(\d+(?:\.\d+)?b)(?:$|[-_/:])/i.exec(input.modelId);
    if (activeMatch) {
      activeParameters = activeMatch[1]!.toUpperCase();
    }
  }

  // Estimate FP16 KV cache bytes at servedContextWindow when architectural dimensions are exposed
  const servedCtx = input.servedContextWindow ?? null;
  let estimatedKvCacheAtServedCtxBytes: number | null = null;
  if (servedCtx !== null && blockCount !== null && kvHeadCount !== null && headDim !== null) {
    // 2 tensors (K + V) * 2 bytes (FP16) * layers * kv_heads * head_dim * ctx
    estimatedKvCacheAtServedCtxBytes = Math.round(
      2 * 2 * blockCount * kvHeadCount * headDim * servedCtx,
    );
  }

  return {
    modelId: input.modelId,
    digest: input.digest ?? null,
    runtimeEngine: input.runtimeEngine,
    deploymentKind: input.deploymentKind,
    family,
    architectureKind,
    totalParameters,
    activeParameters,
    derivedTensorParamCount,
    pleParamCount,
    backboneParamCount,
    expertCount,
    activeExpertCount,
    quantization,
    quantBreakdown,
    weightMemoryBytes: input.weightMemoryBytes ?? null,
    loadedMemoryBytes: input.loadedMemoryBytes ?? null,
    loadedVramBytes: input.loadedVramBytes ?? null,
    advertisedContextWindow,
    modelfileNumCtx,
    servedContextWindow: servedCtx,
    estimatedKvCacheAtServedCtxBytes,
    sizeClass: classifyModelSizeBand(totalParameters),
  };
}

/** Pure parser for macOS `system_profiler SPDisplaysDataType` GPU & Metal lines. */
export function parseMacGpuDisplays(raw: string): {
  readonly gpuModel: string | null;
  readonly gpuCores: number | null;
  readonly metalSupported: boolean | null;
} {
  if (!raw.trim()) return { gpuModel: null, gpuCores: null, metalSupported: null };
  const modelMatch = /Chipset Model:\s*(.+)/i.exec(raw);
  const coresMatch = /Total Number of Cores:\s*(\d+)/i.exec(raw);
  const metalMatch = /Metal Support:\s*(.+)/i.exec(raw);
  return {
    gpuModel: modelMatch ? modelMatch[1]!.trim() : null,
    gpuCores: coresMatch ? Number.parseInt(coresMatch[1]!, 10) : null,
    metalSupported: metalMatch ? /metal/i.test(metalMatch[1]!) : null,
  };
}

/** Pure parser for `where.exe` / `which` output returning the first resolved executable path. */
export function parseExecutableLookupOutput(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^INFO:\s+Could not find files/i.test(line));
  return firstLine ?? null;
}

async function safeWhich(binary: string, platform: string): Promise<string | null> {
  try {
    const lookupBin = platform === "win32" ? "where.exe" : "/usr/bin/which";
    const { stdout } = await execFileAsync(lookupBin, [binary], {
      timeout: 1_500,
      windowsHide: true,
    });
    return parseExecutableLookupOutput(stdout);
  } catch {
    return null;
  }
}

async function fetchJsonQuiet(
  url: string,
  init?: RequestInit,
  timeoutMs = 2_000,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function detectDockerRunningInferenceContainers(
  platform: string,
): Promise<ReadonlyArray<string>> {
  const dockerPath = await safeWhich("docker", platform);
  if (!dockerPath) return [];
  try {
    const { stdout } = await execFileAsync(
      dockerPath,
      ["ps", "--format", "{{.Names}} ({{.Image}}) {{.Ports}}"],
      { timeout: 1_500, windowsHide: true },
    );
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /ollama|vllm|llama|tgi|sglang|litellm/i.test(l));
  } catch {
    return [];
  }
}

/**
 * Discovers actual host hardware, available memory, GPU/Metal, installed & running local runtimes
 * (distinguishing native vs. containerized), active memory commitments, and characterized models.
 */
export async function discoverHostHardwareAndModels(options?: {
  readonly ollamaBaseUrl?: string | undefined;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
}): Promise<PersistentHostHardwareProfile> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- host discovery runs outside Effect runtime
  const platform = options?.platform ?? NodeOS.platform();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- host discovery runs outside Effect runtime
  const arch = options?.arch ?? NodeOS.arch();
  const osRelease = NodeOS.release();
  const cpus = NodeOS.cpus();
  const cpuModel = cpus[0]?.model?.trim() || "unknown";
  const cpuLogicalCores = cpus.length;
  const memSnap = await readAccurateHostMemorySnapshot(platform);
  const installedMemoryBytes = memSnap.installedMemoryBytes;
  const availableMemoryBytes = memSnap.usableAvailableBytes;
  const swapUsedBytes = memSnap.swapUsedBytes;
  const memoryBreakdown = memSnap.breakdown;

  let gpuModel: string | null = null;
  let gpuCores: number | null = null;
  let metalSupported: boolean | null = null;

  if (platform === "darwin") {
    const gpuOut = await execFileAsync("/usr/sbin/system_profiler", ["SPDisplaysDataType"], {
      timeout: 3_000,
    })
      .then((r) => r.stdout)
      .catch(() => "");
    const gpu = parseMacGpuDisplays(gpuOut);
    gpuModel = gpu.gpuModel;
    gpuCores = gpu.gpuCores;
    metalSupported = gpu.metalSupported;
  }

  const ollamaRoot = (options?.ollamaBaseUrl ?? "http://127.0.0.1:11434").replace(/\/v1\/?$/, "");
  const [
    ollamaBin,
    llamaBin,
    mlxBin,
    lmsBin,
    vllmBin,
    dockerBin,
    dockerInference,
    ollamaPs,
    ollamaTags,
  ] = await Promise.all([
    safeWhich("ollama", platform),
    safeWhich("llama-server", platform),
    safeWhich("mlx_lm.server", platform),
    safeWhich("lms", platform),
    safeWhich("vllm", platform),
    safeWhich("docker", platform),
    detectDockerRunningInferenceContainers(platform),
    fetchJsonQuiet(`${ollamaRoot}/api/ps`, { method: "GET" }),
    fetchJsonQuiet(`${ollamaRoot}/api/tags`, { method: "GET" }),
  ]);

  const ollamaContainerRunning = dockerInference.some((c) => /ollama/i.test(c));
  const ollamaRunning = ollamaTags !== null || ollamaPs !== null;
  const ollamaDeployment: "native" | "containerized" | "unknown" = ollamaContainerRunning
    ? "containerized"
    : ollamaBin
      ? "native"
      : "unknown";

  const detectedRuntimes: Array<PersistentHostHardwareProfile["detectedRuntimes"][number]> = [
    {
      name: "ollama",
      binaryPath: ollamaBin,
      deploymentKind: ollamaDeployment,
      running: ollamaRunning,
      endpoint: ollamaRunning ? `${ollamaRoot}/v1` : null,
    },
    {
      name: "llama-server",
      binaryPath: llamaBin,
      deploymentKind: llamaBin ? "native" : "unknown",
      running: false,
      endpoint: null,
    },
    {
      name: "mlx_lm.server",
      binaryPath: mlxBin,
      deploymentKind: mlxBin ? "native" : "unknown",
      running: false,
      endpoint: null,
    },
    {
      name: "lm-studio",
      binaryPath: lmsBin,
      deploymentKind: lmsBin ? "native" : "unknown",
      running: false,
      endpoint: null,
    },
    {
      name: "vllm",
      binaryPath: vllmBin,
      deploymentKind: vllmBin ? "native" : "unknown",
      running: false,
      endpoint: null,
    },
    {
      name: "docker",
      binaryPath: dockerBin,
      deploymentKind: "containerized",
      running: dockerInference.length > 0,
      endpoint: null,
    },
  ];

  // Active loaded model commitments from Ollama `/api/ps`
  const loadedByName = new Map<
    string,
    { readonly size: number | null; readonly sizeVram: number | null; readonly ctx: number | null }
  >();
  const loadedModelsCommitments: Array<
    PersistentHostHardwareProfile["loadedModelsCommitments"][number]
  > = [];

  if (ollamaPs && typeof ollamaPs === "object") {
    const psModels = (
      ollamaPs as {
        models?: ReadonlyArray<{
          name?: string;
          model?: string;
          size?: number;
          size_vram?: number;
          context_length?: number;
        }>;
      }
    ).models;
    if (Array.isArray(psModels)) {
      for (const m of psModels) {
        const id = m.name ?? m.model;
        if (!id) continue;
        const size = typeof m.size === "number" ? m.size : null;
        const sizeVram = typeof m.size_vram === "number" ? m.size_vram : null;
        const ctx =
          typeof m.context_length === "number" && m.context_length > 0 ? m.context_length : null;
        loadedByName.set(id, { size, sizeVram, ctx });
        loadedModelsCommitments.push({
          runtime: "ollama",
          modelId: id,
          memoryBytes: size,
          vramBytes: sizeVram,
          servedContextWindow: ctx,
        });
      }
    }
  }

  // Characterize installed Ollama models (bounded to 24 models so discovery stays fast)
  const installedModels: Array<PersistentModelCharacterization> = [];
  if (ollamaTags && typeof ollamaTags === "object") {
    const tagModels = (
      ollamaTags as {
        models?: ReadonlyArray<{
          name?: string;
          digest?: string;
          size?: number;
          details?: {
            family?: string;
            families?: ReadonlyArray<string>;
            parameter_size?: string;
            quantization_level?: string;
          };
        }>;
      }
    ).models;
    if (Array.isArray(tagModels)) {
      const capped = tagModels.slice(0, 24);
      const shows = await Promise.all(
        capped.map((m) =>
          m.name
            ? fetchJsonQuiet(`${ollamaRoot}/api/show`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name: m.name, verbose: true }),
              })
            : Promise.resolve(null),
        ),
      );
      for (let i = 0; i < capped.length; i += 1) {
        const m = capped[i]!;
        if (!m.name) continue;
        const show = shows[i] as {
          parameters?: string;
          details?: {
            family?: string;
            families?: ReadonlyArray<string>;
            parameter_size?: string;
            quantization_level?: string;
          };
          model_info?: Record<string, unknown>;
          tensors?: ReadonlyArray<{
            readonly name: string;
            readonly type: string;
            readonly shape: ReadonlyArray<number>;
          }>;
        } | null;
        const loaded = loadedByName.get(m.name);
        installedModels.push(
          characterizeModelFromMetadata({
            modelId: m.name,
            digest: m.digest ?? null,
            runtimeEngine: "ollama",
            deploymentKind: ollamaDeployment,
            weightMemoryBytes: typeof m.size === "number" ? m.size : null,
            loadedMemoryBytes: loaded?.size ?? null,
            loadedVramBytes: loaded?.sizeVram ?? null,
            servedContextWindow: loaded?.ctx ?? null,
            parametersText: show?.parameters ?? null,
            tensors: show?.tensors,
            details: show?.details ?? m.details,
            modelInfo: show?.model_info,
          }),
        );
      }
    }
  }

  return {
    discoveredAt: IsoDateTime.make(new Date().toISOString()),
    platform,
    arch,
    osRelease,
    cpuModel,
    cpuLogicalCores,
    installedMemoryBytes,
    availableMemoryBytes,
    memoryBreakdown,
    swapUsedBytes,
    gpuModel,
    gpuCores,
    metalSupported,
    detectedRuntimes,
    loadedModelsCommitments,
    installedModels,
  };
}

/** Renders a clean human-readable Markdown discovery report for any host. */
export function formatHostDiscoveryMarkdown(profile: PersistentHostHardwareProfile): string {
  const fmtGiB = (b: number | null | undefined): string =>
    typeof b === "number" ? `${(b / 1024 ** 3).toFixed(2)} GiB` : "unavailable";
  const mb = profile.memoryBreakdown;

  const lines = [
    "# Host Hardware, Runtime & Model Characterization Discovery",
    "",
    `- **Discovered At:** ${profile.discoveredAt}`,
    `- **Platform / Arch / OS:** \`${profile.platform}\` / \`${profile.arch}\` / \`${profile.osRelease}\``,
    `- **CPU:** ${profile.cpuModel} (${profile.cpuLogicalCores} logical cores)`,
    `- **GPU / Metal:** ${profile.gpuModel ?? "unavailable"} (${profile.gpuCores !== null ? `${profile.gpuCores} cores` : "cores unavailable"}, Metal=${profile.metalSupported === null ? "unknown" : profile.metalSupported ? "yes" : "no"})`,
    `- **Installed Memory:** ${fmtGiB(profile.installedMemoryBytes)}`,
    `- **Usable Available Memory (${mb?.accountingMethod ?? "os.freemem"}):** ${fmtGiB(profile.availableMemoryBytes)}`,
    ...(mb
      ? [
          `- **Memory Breakdown:** OS free=${fmtGiB(mb.osFreeBytes)}, reclaimable(file+purgeable+spec)=${fmtGiB(mb.reclaimableBytes)}, file-backed=${fmtGiB(mb.fileBackedBytes)}, anonymous app=${fmtGiB(mb.anonymousAppBytes)}, wired=${fmtGiB(mb.wiredBytes)}, compressed=${fmtGiB(mb.compressedBytes)}, non-reclaimable used=${fmtGiB(mb.nonReclaimableUsedBytes)}, macOS pressure free=${mb.macMemoryPressureFreePercent !== null ? `${mb.macMemoryPressureFreePercent}%` : "unavailable"}`,
        ]
      : []),
    `- **Current Swap Used:** ${fmtGiB(profile.swapUsedBytes)}`,
    "",
    "## Detected Local Inference Runtimes",
    "| Runtime | Installed Path | Deployment | Running | Endpoint |",
    "|---|---|---|---|---|",
    ...profile.detectedRuntimes.map(
      (r) =>
        `| ${r.name} | \`${r.binaryPath ?? "not found"}\` | ${r.deploymentKind} | ${r.running ? "yes" : "no"} | ${r.endpoint ?? "-"} |`,
    ),
    "",
    "## Existing Loaded Model Commitments",
    ...(profile.loadedModelsCommitments.length === 0
      ? ["- None currently loaded."]
      : profile.loadedModelsCommitments.map(
          (c) =>
            `- **${c.modelId}** (${c.runtime}): RAM=${fmtGiB(c.memoryBytes)}, VRAM=${fmtGiB(c.vramBytes)}, servedCtx=${c.servedContextWindow ?? "unavailable"}`,
        )),
    "",
    "## Installed Models Characterization",
    "| Model | Digest (short) | Band | Arch | Total / Backbone / Active | PLE Table | Experts | Quant | Weight Size | Modelfile / Advertised / Served Ctx |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...profile.installedModels.map((m) => {
      const backboneB =
        typeof m.backboneParamCount === "number"
          ? `${(m.backboneParamCount / 1e9).toFixed(1)}B`
          : "n/a";
      const pleB =
        typeof m.pleParamCount === "number" && m.pleParamCount > 0
          ? `${(m.pleParamCount / 1e9).toFixed(2)}B`
          : "-";
      const shortDigest = m.digest ? m.digest.slice(0, 12) : "n/a";
      return `| \`${m.modelId}\` | \`${shortDigest}\` | ${m.sizeClass} | ${m.architectureKind} | ${m.totalParameters ?? "n/a"} / ${backboneB} / ${m.activeParameters ?? "n/a"} | ${pleB} | ${m.expertCount !== null ? `${m.activeExpertCount ?? "?"}/${m.expertCount}` : "-"} | ${m.quantization ?? "n/a"} | ${fmtGiB(m.weightMemoryBytes)} | ${m.modelfileNumCtx ?? "default"} / ${m.advertisedContextWindow ?? "n/a"} / ${m.servedContextWindow ?? "not loaded"} |`;
    }),
    "",
  ];
  return lines.join("\n");
}
