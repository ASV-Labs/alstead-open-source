// @effect-diagnostics-next-line nodeBuiltinImport:off -- statfs (free disk space) has no Effect FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as HostProcess from "@alstead/shared/HostProcess";
import type {
  LocalModelCheckResult,
  LocalModelPullList,
  LocalModelPullState,
  LocalModelsHardware,
  LocalModelsScanResult,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { LOCAL_MODEL_CATALOG, modelBudgetBytes, rateCatalog } from "./catalog.ts";
import {
  OLLAMA_TAG,
  getJson,
  nowMs,
  ollamaBaseUrl,
  runModelCheck,
  runPull,
} from "./ollamaClient.ts";

/**
 * Local models on the machine Haven runs on: read the hardware, ask the local engines (Ollama,
 * LM Studio) what they have, rate the catalog, download a model through Ollama, and check that a
 * model can do agent work. Talks only to engines on this machine; Ollama's address can be set
 * with OLLAMA_HOST, as Ollama itself reads it.
 */
export class LocalModels extends Context.Service<
  LocalModels,
  {
    readonly scan: Effect.Effect<LocalModelsScanResult>;
    readonly pull: (tag: string) => Effect.Effect<LocalModelPullState>;
    readonly cancelPull?: (tag: string) => Effect.Effect<boolean>;
    readonly pullStatus: Effect.Effect<LocalModelPullList>;
    readonly check: (tag: string) => Effect.Effect<LocalModelCheckResult>;
  }
>()("@alstead/server/localModels/LocalModels") {}

export interface LocalModelsOptions {
  readonly baseUrl?: string;
  readonly runPullImpl?: typeof runPull;
}

export const makeWith = (options: LocalModelsOptions = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const base = options.baseUrl ?? ollamaBaseUrl();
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
      const freeDiskBytes = yield* Effect.tryPromise(() => NodeFSP.statfs(NodeOS.homedir())).pipe(
        Effect.map((stats) => stats.bavail * stats.bsize),
        Effect.orElseSucceed(() => null),
      );
      const base: Omit<LocalModelsHardware, "modelBudgetBytes"> = {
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
      return { ...base, modelBudgetBytes: modelBudgetBytes(base) } satisfies LocalModelsHardware;
    });

    const scan = Effect.gen(function* () {
      const hw = yield* hardware;
      const [version, tags, lmStudio] = yield* Effect.promise((signal) =>
        Promise.all([
          getJson<{ version?: string }>(`${base}/api/version`, 1500, signal),
          getJson<{ models?: { name: string; size?: number }[] }>(`${base}/api/tags`, 3000, signal),
          getJson<unknown>("http://127.0.0.1:1234/v1/models", 1500, signal),
        ]),
      );
      const installed = (tags?.models ?? []).map((m) => ({
        name: m.name,
        sizeBytes: Math.max(0, Math.floor(m.size ?? 0)),
      }));
      const { models, recommendedTag } = rateCatalog(
        hw,
        installed.map((m) => m.name),
      );
      return {
        scannedAt: yield* Clock.currentTimeMillis,
        hardware: hw,
        ollama: {
          status: version || tags ? ("running" as const) : ("not_running" as const),
          version: version?.version ?? null,
          installed,
        },
        lmStudio: { status: lmStudio ? ("running" as const) : ("not_running" as const) },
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

    const pull = (tag: string) =>
      Effect.sync(() => {
        const refuse = (message: string) => ({
          tag,
          status: "failed" as const,
          completedBytes: 0,
          totalBytes: 0,
          message,
          updatedAt: nowMs(),
        });
        // Install only offers the rated models, so only those can be downloaded from here.
        if (!OLLAMA_TAG.test(tag) || !LOCAL_MODEL_CATALOG.some((model) => model.tag === tag)) {
          return refuse("Workshop only installs the models listed in Local models.");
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

    return LocalModels.of({ scan, pull, cancelPull, pullStatus, check });
  });

export const layer = Layer.effect(LocalModels, makeWith());
