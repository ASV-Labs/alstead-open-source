// @effect-diagnostics nodeBuiltinImport:off - statfs and lstat-based read-only MLX/LM Studio cache scans have no Effect FileSystem statfs/lstat equivalent.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@alstead/shared/HostProcess";
import type {
  LocalModelCheckResult,
  LocalModelPullList,
  LocalModelPullState,
  LocalModelsHardware,
  LocalModelsInstalledWeight,
  LocalModelsScanResult,
  LocalModelsTrendingInput,
  LocalModelsTrendingResult,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Settings from "../serverSettings.ts";
import {
  UNIFIED_LOCAL_MODEL_CATALOG,
  type UnifiedLocalModelEntry,
  modelBudgetBytes,
  rateCatalog,
} from "./catalog.ts";
import {
  OLLAMA_TAG,
  getJson,
  nowMs,
  ollamaBaseUrl,
  runModelCheck,
  runPull,
} from "./ollamaClient.ts";
import * as TrendingCatalog from "./trendingCatalog.ts";

const DEFAULT_LM_STUDIO_BASE_URL = "http://127.0.0.1:1234";
const MAX_CACHE_SCAN_DEPTH = 4;
const MAX_CACHE_SCAN_ENTRIES = 500;

/**
 * Local models on the machine Workshop runs on: read the hardware, ask the local engines
 * (Ollama, LM Studio, local MLX caches) what weights are installed, rate the unified catalog
 * with pre-download tok/s estimates, download models (standard, abliterated, trending, or
 * explicit user tags) through Ollama, serve opt-out public trending lists, and check tool-use.
 */
export class LocalModels extends Context.Service<
  LocalModels,
  {
    readonly scan: Effect.Effect<LocalModelsScanResult>;
    readonly pull: (
      tag: string,
      options?: { readonly confirmed?: boolean },
    ) => Effect.Effect<LocalModelPullState>;
    readonly cancelPull: (tag: string) => Effect.Effect<boolean>;
    readonly pullStatus: Effect.Effect<LocalModelPullList>;
    readonly check: (tag: string) => Effect.Effect<LocalModelCheckResult>;
    readonly trending: (
      input?: LocalModelsTrendingInput,
    ) => Effect.Effect<LocalModelsTrendingResult>;
  }
>()("@alstead/server/localModels/LocalModels") {}

export interface LocalModelsOptions {
  readonly baseUrl?: string;
  readonly lmStudioBaseUrl?: string;
  readonly homeDir?: string;
  readonly runPullImpl?: typeof runPull;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Sums regular file sizes inside `dirPath` without ever following symlinks (`lstat` only).
 * Bounded by depth and entry count to prevent slow or cyclic scans.
 */
async function measureRegularBytesNoSymlinks(
  dirPath: string,
  state: { count: number },
  depth = 0,
): Promise<number> {
  if (depth > MAX_CACHE_SCAN_DEPTH || state.count >= MAX_CACHE_SCAN_ENTRIES) {
    return 0;
  }
  let dirStat;
  try {
    dirStat = await NodeFSP.lstat(dirPath);
  } catch {
    return 0;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return 0;
  }
  let entries;
  try {
    entries = await NodeFSP.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (state.count >= MAX_CACHE_SCAN_ENTRIES) break;
    state.count += 1;
    if (entry.isSymbolicLink()) continue;
    const childPath = NodePath.join(dirPath, entry.name);
    let childStat;
    try {
      childStat = await NodeFSP.lstat(childPath);
    } catch {
      continue;
    }
    if (childStat.isSymbolicLink()) continue;
    if (childStat.isFile()) {
      total += childStat.size;
    } else if (childStat.isDirectory()) {
      total += await measureRegularBytesNoSymlinks(childPath, state, depth + 1);
    }
  }
  return total;
}

export async function scanLocalMlxWeights(
  homeDir: string,
): Promise<ReadonlyArray<LocalModelsInstalledWeight>> {
  const hubDir = NodePath.join(homeDir, ".cache", "huggingface", "hub");
  let hubStat;
  try {
    hubStat = await NodeFSP.lstat(hubDir);
  } catch {
    return [];
  }
  if (hubStat.isSymbolicLink() || !hubStat.isDirectory()) {
    return [];
  }
  let entries;
  try {
    entries = await NodeFSP.readdir(hubDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: Array<LocalModelsInstalledWeight> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!entry.name.startsWith("models--") || !entry.name.toLowerCase().includes("mlx")) {
      continue;
    }
    const modelDir = NodePath.join(hubDir, entry.name);
    let modelStat;
    try {
      modelStat = await NodeFSP.lstat(modelDir);
    } catch {
      continue;
    }
    if (modelStat.isSymbolicLink() || !modelStat.isDirectory()) continue;
    const sizeBytes = await measureRegularBytesNoSymlinks(modelDir, { count: 0 });
    const friendlyName = entry.name.slice("models--".length).replace(/--/g, "/");
    results.push({
      name: friendlyName,
      sizeBytes: Math.max(0, Math.floor(sizeBytes)),
    });
  }
  return results;
}

export async function scanLocalLmStudioDiskWeights(
  homeDir: string,
): Promise<ReadonlyArray<LocalModelsInstalledWeight>> {
  const modelsDir = NodePath.join(homeDir, ".lmstudio", "models");
  let rootStat;
  try {
    rootStat = await NodeFSP.lstat(modelsDir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  let publishers;
  try {
    publishers = await NodeFSP.readdir(modelsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: Array<LocalModelsInstalledWeight> = [];
  for (const pub of publishers) {
    if (pub.isSymbolicLink() || !pub.isDirectory()) continue;
    const pubPath = NodePath.join(modelsDir, pub.name);
    let pubStat;
    try {
      pubStat = await NodeFSP.lstat(pubPath);
    } catch {
      continue;
    }
    if (pubStat.isSymbolicLink() || !pubStat.isDirectory()) continue;
    let repos;
    try {
      repos = await NodeFSP.readdir(pubPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const repo of repos) {
      if (repo.isSymbolicLink() || !repo.isDirectory()) continue;
      const repoPath = NodePath.join(pubPath, repo.name);
      const sizeBytes = await measureRegularBytesNoSymlinks(repoPath, { count: 0 });
      if (sizeBytes > 0) {
        results.push({
          name: `${pub.name}/${repo.name}`,
          sizeBytes: Math.max(0, Math.floor(sizeBytes)),
        });
      }
    }
  }
  return results;
}

function normalizeModelToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Matches installed external weights (LM Studio / MLX) against catalog tags so already-downloaded
 * weights can be marked installed and reused across engines.
 */
export function matchCatalogTagsFromExternalWeights(
  weights: ReadonlyArray<LocalModelsInstalledWeight>,
  catalog: ReadonlyArray<UnifiedLocalModelEntry> = UNIFIED_LOCAL_MODEL_CATALOG,
): ReadonlyArray<string> {
  if (weights.length === 0) return [];
  const matched = new Set<string>();
  const normalizedWeights = weights.map((w) => ({
    raw: w.name,
    norm: normalizeModelToken(w.name),
  }));

  for (const entry of catalog) {
    const tagNoRegistry = entry.tag.replace(/^hf\.co\//i, "").replace(/:[^:]+$/, "");
    const tagNorm = normalizeModelToken(tagNoRegistry);
    const nameNorm = normalizeModelToken(entry.name.replace(/\(MoE\)|\(Abliterated\)/gi, ""));
    for (const w of normalizedWeights) {
      if (w.raw === entry.tag) {
        matched.add(entry.tag);
        continue;
      }
      if (tagNorm.length >= 6 && w.norm.includes(tagNorm)) {
        matched.add(entry.tag);
        continue;
      }
      if (
        entry.catalogKind !== "abliterated" &&
        nameNorm.length >= 6 &&
        w.norm.includes(nameNorm) &&
        !w.norm.includes("abliterated")
      ) {
        matched.add(entry.tag);
      }
    }
  }
  return [...matched];
}

function mergeInstalledWeights(
  primary: ReadonlyArray<LocalModelsInstalledWeight>,
  secondary: ReadonlyArray<LocalModelsInstalledWeight>,
): ReadonlyArray<LocalModelsInstalledWeight> {
  const byName = new Map<string, LocalModelsInstalledWeight>();
  for (const item of [...primary, ...secondary]) {
    const existing = byName.get(item.name);
    if (!existing || item.sizeBytes > existing.sizeBytes) {
      byName.set(item.name, item);
    }
  }
  return [...byName.values()];
}

export const makeWith = (options: LocalModelsOptions = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const trendingOption = yield* Effect.serviceOption(TrendingCatalog.TrendingCatalog);
    const settingsOption = yield* Effect.serviceOption(Settings.ServerSettingsService);
    const base = options.baseUrl ?? ollamaBaseUrl();
    const lmStudioBase = options.lmStudioBaseUrl ?? DEFAULT_LM_STUDIO_BASE_URL;
    const homeDir = options.homeDir ?? NodeOS.homedir();
    const runPullFn = options.runPullImpl ?? runPull;
    const pulls = new Map<string, LocalModelPullState>();
    const pullControllers = new Map<string, AbortController>();
    const activePullTokens = new Map<string, number>();
    let nextPullToken = 0;

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        activePullTokens.clear();
        for (const controller of pullControllers.values()) {
          controller.abort();
        }
        pullControllers.clear();
      }),
    );

    const readNvidia = spawner
      .string(
        ChildProcess.make(
          "nvidia-smi",
          ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
          { stdin: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.timeout("2 seconds"),
        Effect.orElseSucceed(() => ""),
      );

    const hardware = Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      const cpus = NodeOS.cpus();
      const totalMemoryBytes = NodeOS.totalmem();
      const unifiedMemory = platform === "darwin" && arch === "arm64";
      let gpuName: string | null = null;
      let gpuMemoryBytes: number | null = null;
      if (!unifiedMemory && platform !== "darwin") {
        // First NVIDIA GPU only; AMD and Intel GPUs are rated as CPU-only for now.
        const [name, mib] =
          (yield* readNvidia)
            .split("\n")[0]
            ?.split(",")
            .map((s) => s.trim()) ?? [];
        if (name && mib && Number.isFinite(Number(mib))) {
          gpuName = name;
          gpuMemoryBytes = Number(mib) * 2 ** 20;
        }
      }
      const freeDiskBytes = yield* Effect.tryPromise(() => NodeFSP.statfs(homeDir)).pipe(
        Effect.map((stats) => stats.bavail * stats.bsize),
        Effect.orElseSucceed(() => null),
      );
      const baseHw: Omit<LocalModelsHardware, "modelBudgetBytes"> = {
        platform,
        arch,
        cpuModel: cpus[0]?.model?.trim() ?? "Unknown",
        cpuCount: cpus.length,
        totalMemoryBytes,
        unifiedMemory,
        gpuName: unifiedMemory ? (cpus[0]?.model?.trim() ?? null) : gpuName,
        gpuMemoryBytes,
        freeDiskBytes,
      };
      return {
        ...baseHw,
        modelBudgetBytes: modelBudgetBytes(baseHw),
      } satisfies LocalModelsHardware;
    });

    const scan = Effect.gen(function* () {
      const hw = yield* hardware;
      const [version, tags, lmStudioResp, lmStudioDisk, mlxWeights] = yield* Effect.promise(
        (signal) =>
          Promise.all([
            getJson<{ version?: string }>(`${base}/api/version`, 1500, signal),
            getJson<{ models?: { name: string; size?: number }[] }>(
              `${base}/api/tags`,
              3000,
              signal,
            ),
            getJson<{ data?: Array<{ id?: string }> }>(`${lmStudioBase}/v1/models`, 1500, signal),
            scanLocalLmStudioDiskWeights(homeDir),
            scanLocalMlxWeights(homeDir),
          ]),
      );

      const ollamaInstalled: Array<LocalModelsInstalledWeight> = (tags?.models ?? []).map((m) => ({
        name: m.name,
        sizeBytes: Math.max(0, Math.floor(m.size ?? 0)),
      }));

      const lmStudioHttpInstalled: Array<LocalModelsInstalledWeight> = Array.isArray(
        lmStudioResp?.data,
      )
        ? lmStudioResp.data
            .filter(
              (entry): entry is { id: string } =>
                typeof entry?.id === "string" && entry.id.trim().length > 0,
            )
            .map((entry) => ({ name: entry.id.trim(), sizeBytes: 0 }))
        : [];
      const lmStudioInstalled = mergeInstalledWeights(lmStudioDisk, lmStudioHttpInstalled);

      const reusedCatalogTags = matchCatalogTagsFromExternalWeights([
        ...lmStudioInstalled,
        ...mlxWeights,
      ]);

      const { models, recommendedTag } = rateCatalog(hw, [
        ...ollamaInstalled.map((m) => m.name),
        ...reusedCatalogTags,
      ]);

      return {
        scannedAt: yield* Clock.currentTimeMillis,
        hardware: hw,
        ollama: {
          status: version || tags ? ("running" as const) : ("not_running" as const),
          version: version?.version ?? null,
          installed: ollamaInstalled,
        },
        lmStudio: {
          status: lmStudioResp ? ("running" as const) : ("not_running" as const),
          installed: [...lmStudioInstalled],
        },
        mlx: {
          status: mlxWeights.length > 0 ? ("running" as const) : ("not_running" as const),
          installed: [...mlxWeights],
        },
        models,
        recommendedTag,
      } satisfies LocalModelsScanResult;
    });

    const setPull = (tag: string, patch: Partial<LocalModelPullState>) => {
      const previous = pulls.get(tag);
      pulls.set(tag, {
        tag,
        status: "pulling",
        completedBytes: 0,
        totalBytes: 0,
        message: null,
        ...previous,
        ...patch,
        updatedAt: nowMs(),
      });
    };

    const pull = (tag: string, pullOptions?: { readonly confirmed?: boolean }) =>
      Effect.gen(function* () {
        const refuse = (message: string): LocalModelPullState => ({
          tag,
          status: "failed",
          completedBytes: 0,
          totalBytes: 0,
          message,
          updatedAt: nowMs(),
        });

        if (!OLLAMA_TAG.test(tag)) {
          return refuse(
            "Invalid model tag. Use a registry/owner/model:tag name without spaces or '..'.",
          );
        }

        const inCatalog = UNIFIED_LOCAL_MODEL_CATALOG.some((model) => model.tag === tag);
        const inTrending = Option.isSome(trendingOption)
          ? yield* trendingOption.value.isCachedTrendingTag(tag)
          : false;
        const confirmed = pullOptions?.confirmed ?? true;

        if (!inCatalog && !inTrending && !confirmed) {
          return refuse("Confirm pulling this custom model tag before downloading.");
        }

        const running = [...pulls.values()].find((p) => p.status === "pulling");
        if (running && running.tag !== tag) {
          return refuse(`Wait for ${running.tag} to finish downloading first.`);
        }
        if (pulls.get(tag)?.status !== "pulling") {
          pulls.delete(tag);
          const previousController = pullControllers.get(tag);
          const runToken = ++nextPullToken;
          activePullTokens.set(tag, runToken);
          previousController?.abort();
          const controller = new AbortController();
          pullControllers.set(tag, controller);
          setPull(tag, { status: "pulling", message: "Starting" });
          void runPullFn(
            base,
            tag,
            (patch) => {
              // Ignore late progress/error callbacks from an aborted/superseded pull run.
              if (activePullTokens.get(tag) !== runToken) return;
              setPull(tag, patch);
            },
            undefined,
            controller.signal,
          ).finally(() => {
            if (activePullTokens.get(tag) === runToken) {
              activePullTokens.delete(tag);
              if (pullControllers.get(tag) === controller) {
                pullControllers.delete(tag);
              }
            }
          });
        }
        return pulls.get(tag)!;
      });

    const cancelPull = (tag: string) =>
      Effect.sync(() => {
        const controller = pullControllers.get(tag);
        if (controller === undefined) return false;
        // Invalidate the active token BEFORE aborting so the old run's async catch/finally
        // can never clobber a newly started re-pull for the same tag.
        activePullTokens.delete(tag);
        pullControllers.delete(tag);
        controller.abort();
        setPull(tag, { status: "failed", message: "Download cancelled." });
        return true;
      });

    const pullStatus = Effect.sync(() => ({ pulls: [...pulls.values()] }));

    const check = (tag: string) =>
      OLLAMA_TAG.test(tag)
        ? Effect.promise((signal) => runModelCheck(base, tag, undefined, signal))
        : Effect.succeed({
            tag,
            passed: false,
            tokensPerSecond: null,
            steps: [
              { label: "Model name", ok: false, detail: "That isn't a model name Ollama accepts." },
            ],
            checkedAt: nowMs(),
          });

    const trending = (input: LocalModelsTrendingInput = {}) =>
      Effect.gen(function* () {
        const hw = yield* hardware;
        if (Option.isSome(trendingOption)) {
          return yield* trendingOption.value.getTrending(input, hw);
        }
        const enabled = Option.isSome(settingsOption)
          ? ((yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
              ?.localModelsTrendingEnabled ?? true)
          : true;
        return yield* Effect.promise((signal) =>
          TrendingCatalog.fetchPublicTrendingModels({
            enabled,
            hardware: hw,
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            signal,
          }),
        );
      });

    return LocalModels.of({ scan, pull, cancelPull, pullStatus, check, trending });
  });

export const layer = Layer.effect(LocalModels, makeWith());
