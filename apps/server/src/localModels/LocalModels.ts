// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off - statfs/lstat cache scans and official in-app Ollama bootstrap installer.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as HostProcess from "@alstead/shared/HostProcess";
import type {
  LocalModelCheckResult,
  LocalModelPullList,
  LocalModelPullState,
  LocalModelsHardware,
  LocalModelsInstalledWeight,
  LocalModelsScanResult,
  LocalModelsSetupOllamaResult,
  LocalModelsTrendingInput,
  LocalModelsTrendingResult,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
const DEFAULT_LLAMA_CPP_CANDIDATE_URLS = [
  "http://127.0.0.1:8080",
  "http://127.0.0.1:8000",
  "http://127.0.0.1:30000",
] as const;
const OLLAMA_MACOS_ZIP_URL = "https://ollama.com/download/Ollama-darwin.zip";
const OLLAMA_WINDOWS_EXE_URL = "https://ollama.com/download/OllamaSetup.exe";
const MAX_INSTALLER_DOWNLOAD_BYTES = 1_500 * 1024 * 1024;
const ALLOWED_OLLAMA_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "ollama.com",
  "www.ollama.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const OLLAMA_TRUSTED_SIGNER_RE = /\b(?:Ollama|Infra Technologies)\b/i;
const AuthenticodeSignatureSchema = Schema.fromJsonString(
  Schema.Struct({
    Status: Schema.optional(Schema.String),
    Subject: Schema.optional(Schema.String),
  }),
);
const decodeAuthenticodeSignature = Schema.decodeUnknownSync(AuthenticodeSignatureSchema);
const MAX_CACHE_SCAN_DEPTH = 4;
const MAX_CACHE_SCAN_ENTRIES = 500;

export interface DetectedOllamaBinary {
  readonly executablePath: string | null;
  readonly appBundlePath: string | null;
  readonly installedOnDisk: boolean;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function findExecutableInPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const pathValue = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of pathValue.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = NodePath.join(trimmed, name);
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function detectOllamaOnDisk(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): Promise<DetectedOllamaBinary> {
  if (platform === "darwin") {
    const appCandidates = [
      "/Applications/Ollama.app",
      NodePath.join(homeDir, "Applications", "Ollama.app"),
    ];
    let appBundlePath: string | null = null;
    for (const candidate of appCandidates) {
      if (await fileExists(candidate)) {
        appBundlePath = candidate;
        break;
      }
    }
    const pathOllama = await findExecutableInPath("ollama", env, platform);
    const binCandidates = [
      ...(appBundlePath ? [NodePath.join(appBundlePath, "Contents", "Resources", "ollama")] : []),
      "/opt/homebrew/bin/ollama",
      "/usr/local/bin/ollama",
      ...(pathOllama ? [pathOllama] : []),
    ];
    let executablePath: string | null = null;
    for (const candidate of binCandidates) {
      if (await fileExists(candidate)) {
        executablePath = candidate;
        break;
      }
    }
    return {
      executablePath,
      appBundlePath,
      installedOnDisk: appBundlePath !== null || executablePath !== null,
    };
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? NodePath.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const pathOllamaExe = await findExecutableInPath("ollama.exe", env, platform);
    const pathOllama = await findExecutableInPath("ollama", env, platform);
    const candidates = [
      NodePath.join(localAppData, "Programs", "Ollama", "ollama.exe"),
      NodePath.join(programFiles, "Ollama", "ollama.exe"),
      ...(pathOllamaExe ? [pathOllamaExe] : []),
      ...(pathOllama ? [pathOllama] : []),
    ];
    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        return { executablePath: candidate, appBundlePath: null, installedOnDisk: true };
      }
    }
    return { executablePath: null, appBundlePath: null, installedOnDisk: false };
  }

  const pathOllama = await findExecutableInPath("ollama", env, platform);
  const linuxCandidates = [
    ...(pathOllama ? [pathOllama] : []),
    "/usr/local/bin/ollama",
    "/usr/bin/ollama",
    NodePath.join(homeDir, ".local", "bin", "ollama"),
  ];
  for (const candidate of linuxCandidates) {
    if (await fileExists(candidate)) {
      return { executablePath: candidate, appBundlePath: null, installedOnDisk: true };
    }
  }
  return { executablePath: null, appBundlePath: null, installedOnDisk: false };
}

async function scanLocalLlamaCpp(signal?: AbortSignal): Promise<{
  readonly status: "running" | "not_running";
  readonly baseUrl: string | null;
  readonly installed: ReadonlyArray<LocalModelsInstalledWeight>;
}> {
  for (const baseUrl of DEFAULT_LLAMA_CPP_CANDIDATE_URLS) {
    const resp = await getJson<{ data?: Array<{ id?: string }> }>(
      `${baseUrl}/v1/models`,
      800,
      signal,
    );
    if (!resp) continue;
    const models: Array<LocalModelsInstalledWeight> = Array.isArray(resp.data)
      ? resp.data
          .filter(
            (entry): entry is { id: string } =>
              typeof entry?.id === "string" && entry.id.trim().length > 0,
          )
          .map((entry) => ({ name: entry.id.trim(), sizeBytes: 0 }))
      : [];
    return {
      status: "running",
      baseUrl: `${baseUrl}/v1`,
      installed: models,
    };
  }
  return { status: "not_running", baseUrl: null, installed: [] };
}

function isAllowedOllamaDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_OLLAMA_DOWNLOAD_HOSTS.has(host) || host.endsWith(".ollama.com");
  } catch {
    return false;
  }
}

async function downloadFileToPath(
  url: string,
  destPath: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<void> {
  let currentUrl = url;
  let response: Response | null = null;
  for (let hop = 0; hop <= 5; hop += 1) {
    if (!isAllowedOllamaDownloadUrl(currentUrl)) {
      throw new Error(`Refused download from untrusted origin: ${currentUrl}`);
    }
    const res = await fetchImpl(currentUrl, {
      redirect: "manual",
      ...(signal !== undefined ? { signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      void res.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`HTTP ${res.status} redirect missing Location header`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    response = res;
    break;
  }
  if (!response) {
    throw new Error("Too many redirects while downloading Ollama installer.");
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status} downloading ${currentUrl}`);
  }
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_INSTALLER_DOWNLOAD_BYTES) {
      void response.body.cancel().catch(() => undefined);
      throw new Error(
        `Ollama download size (${declaredBytes} bytes) exceeds safety limit (${MAX_INSTALLER_DOWNLOAD_BYTES} bytes).`,
      );
    }
  }
  let downloadedBytes = 0;
  const sizeGuard = new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloadedBytes += chunk.byteLength;
      if (downloadedBytes > MAX_INSTALLER_DOWNLOAD_BYTES) {
        callback(
          new Error(
            `Ollama download exceeded maximum allowed size (${MAX_INSTALLER_DOWNLOAD_BYTES} bytes).`,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  const out = NodeFS.createWriteStream(destPath);
  const readable = NodeStream.Readable.fromWeb(
    response.body as Parameters<typeof NodeStream.Readable.fromWeb>[0],
  );
  try {
    await NodeStreamPromises.pipeline(readable, sizeGuard, out);
  } catch (err) {
    await NodeFSP.rm(destPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function runExecFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(err);
    };
    const onAbort = () => fail(new Error(`${command} was cancelled.`));

    const timer = setTimeout(() => {
      fail(new Error(`${command} timed out after ${Math.round(options.timeoutMs / 1000)}s.`));
    }, options.timeoutMs);

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => fail(err));
    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${command} exited with ${code ?? sig ?? "unknown"}`));
      }
    });
  });
}

function spawnDetached(
  command: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): void {
  const child = NodeChildProcess.spawn(command, [...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    ...(env ? { env } : {}),
  });
  child.unref();
}

async function waitForOllamaVersion(
  base: string,
  maxWaitMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const deadline = nowMs() + maxWaitMs;
  while (nowMs() < deadline && !signal?.aborted) {
    const version = await getJson<{ version?: string }>(`${base}/api/version`, 1200, signal);
    if (version) return version.version ?? "";
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
  }
  return null;
}

/**
 * Local models on the machine Workshop runs on: read the hardware, ask the local engines
 * (Ollama, LM Studio, llama.cpp, local MLX caches) what weights are installed, rate the unified
 * catalog with pre-download tok/s estimates, install/start Ollama in-app, download models
 * (standard, abliterated, trending, or explicit user tags) through Ollama, serve opt-out public
 * trending lists, and check tool-use.
 */
export class LocalModels extends Context.Service<
  LocalModels,
  {
    readonly scan: Effect.Effect<LocalModelsScanResult>;
    readonly setupOllama: Effect.Effect<LocalModelsSetupOllamaResult>;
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
      const platform = yield* HostProcess.Platform;
      const env = yield* HostProcess.Environment;
      const [version, tags, lmStudioResp, lmStudioDisk, mlxWeights, llamaCppScan, ollamaDisk] =
        yield* Effect.promise((signal) =>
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
            scanLocalLlamaCpp(signal),
            detectOllamaOnDisk(platform, homeDir, env),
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
        ...llamaCppScan.installed,
        ...mlxWeights,
      ]);

      const { models, recommendedTag } = rateCatalog(hw, [
        ...ollamaInstalled.map((m) => m.name),
        ...reusedCatalogTags,
      ]);

      const ollamaRunning = Boolean(version || tags);
      return {
        scannedAt: yield* Clock.currentTimeMillis,
        hardware: hw,
        ollama: {
          status: ollamaRunning ? ("running" as const) : ("not_running" as const),
          installedOnDisk: ollamaRunning || ollamaDisk.installedOnDisk,
          version: version?.version ?? null,
          installed: ollamaInstalled,
        },
        lmStudio: {
          status: lmStudioResp ? ("running" as const) : ("not_running" as const),
          installed: [...lmStudioInstalled],
        },
        llamaCpp: {
          status: llamaCppScan.status,
          baseUrl: llamaCppScan.baseUrl,
          installed: [...llamaCppScan.installed],
        },
        mlx: {
          status: mlxWeights.length > 0 ? ("running" as const) : ("not_running" as const),
          installed: [...mlxWeights],
        },
        models,
        recommendedTag,
      } satisfies LocalModelsScanResult;
    });

    const setupOllama = Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const env = yield* HostProcess.Environment;
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;

      const result = yield* Effect.promise(
        async (signal): Promise<LocalModelsSetupOllamaResult> => {
          const alreadyRunning = await getJson<{ version?: string }>(
            `${base}/api/version`,
            1500,
            signal,
          );
          if (alreadyRunning) {
            return {
              status: "running",
              installedOnDisk: true,
              version: alreadyRunning.version ?? null,
              message: null,
            };
          }

          const startDetected = async (detected: DetectedOllamaBinary): Promise<string | null> => {
            const ollamaEnv: NodeJS.ProcessEnv = {
              ...env,
              OLLAMA_CONTEXT_LENGTH: env.OLLAMA_CONTEXT_LENGTH ?? "16384",
            };
            // Prefer spawning the CLI daemon directly with `ollamaEnv` so `OLLAMA_CONTEXT_LENGTH`
            // is honored (`open -a` on macOS does not forward environment variables to GUI apps).
            if (detected.executablePath) {
              spawnDetached(detected.executablePath, ["serve"], ollamaEnv);
            } else if (platform === "darwin" && detected.appBundlePath) {
              spawnDetached("open", ["-g", "-a", detected.appBundlePath]);
            } else {
              return null;
            }
            return waitForOllamaVersion(base, 15_000, signal);
          };

          const detected = await detectOllamaOnDisk(platform, homeDir, env);
          if (detected.installedOnDisk) {
            const startedVersion = await startDetected(detected);
            if (startedVersion !== null) {
              return {
                status: "running",
                installedOnDisk: true,
                version: startedVersion || null,
                message: null,
              };
            }
            return {
              status: "installed",
              installedOnDisk: true,
              version: null,
              message:
                "Ollama is installed on this computer but did not respond on port 11434 yet. Open Ollama and click Check again.",
            };
          }

          // Not installed on disk: perform official in-app installation so users never need to open a browser.
          const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-ollama-"));
          try {
            if (platform === "darwin") {
              const zipPath = NodePath.join(tmpDir, "Ollama-darwin.zip");
              const extractDir = NodePath.join(tmpDir, "extract");
              await NodeFSP.mkdir(extractDir, { recursive: true });
              await downloadFileToPath(OLLAMA_MACOS_ZIP_URL, zipPath, fetchImpl, signal);
              await runExecFileAsync("ditto", ["-x", "-k", zipPath, extractDir], {
                timeoutMs: 120_000,
                signal,
              });
              const extractedApp = NodePath.join(extractDir, "Ollama.app");
              if (!(await fileExists(extractedApp))) {
                return {
                  status: "failed",
                  installedOnDisk: false,
                  version: null,
                  message: "Downloaded Ollama archive did not contain Ollama.app.",
                };
              }
              await runExecFileAsync("codesign", ["--verify", "--deep", "--strict", extractedApp], {
                timeoutMs: 30_000,
                signal,
              });
              const certInfo = await runExecFileAsync("codesign", ["-dvv", extractedApp], {
                timeoutMs: 15_000,
                signal,
              });
              const combinedCertInfo = `${certInfo.stdout}\n${certInfo.stderr}`;
              if (
                !/Authority=Developer ID Application:/i.test(combinedCertInfo) ||
                !OLLAMA_TRUSTED_SIGNER_RE.test(combinedCertInfo)
              ) {
                return {
                  status: "failed",
                  installedOnDisk: false,
                  version: null,
                  message:
                    "Downloaded Ollama.app failed Apple Developer ID publisher verification.",
                };
              }
              const userAppsDir = NodePath.join(homeDir, "Applications");
              await NodeFSP.mkdir(userAppsDir, { recursive: true });
              const targetApp = NodePath.join(userAppsDir, "Ollama.app");
              await NodeFSP.rm(targetApp, { recursive: true, force: true });
              await NodeFSP.rename(extractedApp, targetApp);
              spawnDetached("open", ["-g", "-a", targetApp]);
              const startedVersion = await waitForOllamaVersion(base, 20_000, signal);
              return {
                status: startedVersion !== null ? "running" : "installed",
                installedOnDisk: true,
                version: startedVersion || null,
                message:
                  startedVersion !== null
                    ? null
                    : "Ollama was installed into ~/Applications/Ollama.app. Finish opening Ollama if prompted, then click Check again.",
              };
            }

            if (platform === "win32") {
              const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
              const systemPowerShell = NodePath.join(
                systemRoot,
                "System32",
                "WindowsPowerShell",
                "v1.0",
                "powershell.exe",
              );
              const verifyWindowsAuthenticode = async (
                exePath: string,
                trustedRe: RegExp,
              ): Promise<boolean> => {
                if (!(await fileExists(systemPowerShell)) || !(await fileExists(exePath))) {
                  return false;
                }
                const sigCheck = await runExecFileAsync(
                  systemPowerShell,
                  [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "$s = Get-AuthenticodeSignature -LiteralPath $env:ALSTEAD_VERIFY_EXE; [pscustomobject]@{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress",
                  ],
                  {
                    timeoutMs: 30_000,
                    signal,
                    env: { ...env, ALSTEAD_VERIFY_EXE: exePath },
                  },
                );
                const parsedSig = decodeAuthenticodeSignature(sigCheck.stdout.trim());
                return parsedSig.Status === "Valid" && trustedRe.test(parsedSig.Subject ?? "");
              };

              let installedViaWinget = false;
              const localAppData = env.LOCALAPPDATA ?? NodePath.join(homeDir, "AppData", "Local");
              const wingetPath = NodePath.join(
                localAppData,
                "Microsoft",
                "WindowsApps",
                "winget.exe",
              );
              if (await fileExists(wingetPath)) {
                try {
                  await runExecFileAsync(
                    wingetPath,
                    [
                      "install",
                      "--id",
                      "Ollama.Ollama",
                      "-e",
                      "--silent",
                      "--accept-package-agreements",
                      "--accept-source-agreements",
                    ],
                    { timeoutMs: 300_000, signal },
                  );
                  installedViaWinget = true;
                } catch {
                  installedViaWinget = false;
                }
              }
              if (!installedViaWinget) {
                const installerPath = NodePath.join(tmpDir, "OllamaSetup.exe");
                await downloadFileToPath(OLLAMA_WINDOWS_EXE_URL, installerPath, fetchImpl, signal);
                // Verify Authenticode signature & trusted publisher using System32 PowerShell before executing.
                const trusted = await verifyWindowsAuthenticode(
                  installerPath,
                  OLLAMA_TRUSTED_SIGNER_RE,
                );
                if (!trusted) {
                  return {
                    status: "failed",
                    installedOnDisk: false,
                    version: null,
                    message:
                      "Downloaded OllamaSetup.exe failed Windows Authenticode publisher verification.",
                  };
                }
                await runExecFileAsync(installerPath, ["/VERYSILENT", "/NORESTART"], {
                  timeoutMs: 300_000,
                  signal,
                });
              }
              const postInstall = await detectOllamaOnDisk(platform, homeDir, env);
              if (
                postInstall.executablePath &&
                !(await verifyWindowsAuthenticode(
                  postInstall.executablePath,
                  OLLAMA_TRUSTED_SIGNER_RE,
                ))
              ) {
                return {
                  status: "failed",
                  installedOnDisk: false,
                  version: null,
                  message:
                    "Installed ollama.exe failed Windows Authenticode publisher verification.",
                };
              }
              const startedVersion =
                (await waitForOllamaVersion(base, 5_000, signal)) ??
                (postInstall.installedOnDisk ? await startDetected(postInstall) : null);
              return {
                status:
                  startedVersion !== null
                    ? "running"
                    : postInstall.installedOnDisk
                      ? "installed"
                      : "failed",
                installedOnDisk: postInstall.installedOnDisk || startedVersion !== null,
                version: startedVersion || null,
                message:
                  startedVersion !== null
                    ? null
                    : "Ollama installation finished but the background service is still starting. Click Check again in a moment.",
              };
            }

            return {
              status: "failed",
              installedOnDisk: false,
              version: null,
              message:
                "Automatic Ollama installation is supported on macOS and Windows. On Linux, run `curl -fsSL https://ollama.com/install.sh | sh` in a terminal.",
            };
          } catch (error) {
            return {
              status: "failed",
              installedOnDisk: false,
              version: null,
              message:
                error instanceof Error && error.message.trim().length > 0
                  ? `Could not install Ollama automatically: ${error.message}`
                  : "Could not install Ollama automatically.",
            };
          } finally {
            await NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      );

      return result;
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

    return LocalModels.of({ scan, setupOllama, pull, cancelPull, pullStatus, check, trending });
  });

export const layer = Layer.effect(LocalModels, makeWith());
