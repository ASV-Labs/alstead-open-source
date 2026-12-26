import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_TASK_ROUTING_POLICY,
  isPrivateNetworkAddress,
  type ActiveLocalModelSelection,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type EnvironmentId,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type LocalComputeTelemetrySnapshot,
  type RoutingReceipt,
  type TaskLane,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "@alstead/contracts";
import {
  buildAutoTunePolicyPatch,
  deriveAvailableLocalModelsFromServers,
  mergeTaskRoutingPolicyPatch,
  previewJevRouteLocally,
} from "@alstead/client-runtime/task-routing";
import { squashAtomCommandFailure } from "@alstead/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { computerHardwareAtom } from "../../state/inference";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import { resolveEffectiveLocalComputeSnapshot } from "./localComputePresentation";

export { resolveEffectiveLocalComputeSnapshot };

const NO_ENVIRONMENT_ID = "__unselected__" as EnvironmentId;

export interface CachedLocalComputeState {
  readonly snapshot: LocalComputeTelemetrySnapshot | null;
  readonly policy: TaskRoutingPolicy;
  readonly activeModel: ActiveLocalModelSelection | null;
  readonly latestReceipt: RoutingReceipt | null;
  readonly benchmarkResult: BenchmarkLocalModelsResult | null;
  readonly lastUpdatedAt: number | null;
}

const localComputeCacheByEnvironment = new Map<EnvironmentId, CachedLocalComputeState>();

export function clearLocalComputeCacheForTests(): void {
  localComputeCacheByEnvironment.clear();
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export interface LocalComputeController {
  readonly environmentId: EnvironmentId | null;
  readonly connected: boolean;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly hasLocalInference: boolean;
  readonly inferenceServersById: Readonly<
    Record<string, { readonly enabled: boolean; readonly baseUrl: string }>
  >;
  readonly snapshot: LocalComputeTelemetrySnapshot;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly benchmarking: boolean;
  readonly unloadingKey: string | null;
  readonly benchmarkResult: BenchmarkLocalModelsResult | null;
  readonly errorMessage: string | null;
  readonly noticeMessage: string | null;
  readonly refresh: () => Promise<boolean>;
  readonly switchModel: (
    serverId: InferenceServerId,
    modelId: string,
    lane?: TaskLane,
  ) => Promise<boolean>;
  readonly unloadModel: (serverId: InferenceServerId, modelId: string) => Promise<boolean>;
  readonly unloadAllModels: () => Promise<number>;
  readonly updatePolicy: (patch: TaskRoutingPolicyPatch) => Promise<boolean>;
  readonly previewRoute: (
    prompt: string,
    hasImageAttachments?: boolean,
  ) => Promise<RoutingReceipt | null>;
  readonly runBenchmark: (
    input?: BenchmarkLocalModelsInput,
  ) => Promise<BenchmarkLocalModelsResult | null>;
  readonly applyBenchmarkLanes: () => Promise<boolean>;
  readonly clearMessages: () => void;
}

export function useLocalComputeController(
  environmentId: EnvironmentId | null,
  options?: { readonly autoFetch?: boolean },
): LocalComputeController {
  const autoFetch = options?.autoFetch !== false;
  const cached = environmentId ? localComputeCacheByEnvironment.get(environmentId) : undefined;
  const [liveSnapshot, setLiveSnapshot] = useState<LocalComputeTelemetrySnapshot | null>(
    () => cached?.snapshot ?? null,
  );
  const [policy, setPolicy] = useState<TaskRoutingPolicy>(
    () => cached?.policy ?? DEFAULT_TASK_ROUTING_POLICY,
  );
  const [activeModel, setActiveModel] = useState<ActiveLocalModelSelection | null>(
    () => cached?.activeModel ?? null,
  );
  const [latestReceipt, setLatestReceipt] = useState<RoutingReceipt | null>(
    () => cached?.latestReceipt ?? null,
  );
  const [benchmarkResult, setBenchmarkResult] = useState<BenchmarkLocalModelsResult | null>(
    () => cached?.benchmarkResult ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [benchmarking, setBenchmarking] = useState(false);
  const [unloadingKey, setUnloadingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const trackedEnvironmentId = useRef<EnvironmentId | null>(environmentId);

  useEffect(() => {
    if (trackedEnvironmentId.current === environmentId) return;
    trackedEnvironmentId.current = environmentId;
    const next = environmentId ? localComputeCacheByEnvironment.get(environmentId) : undefined;
    setLiveSnapshot(next?.snapshot ?? null);
    setPolicy(next?.policy ?? DEFAULT_TASK_ROUTING_POLICY);
    setActiveModel(next?.activeModel ?? null);
    setLatestReceipt(next?.latestReceipt ?? null);
    setBenchmarkResult(next?.benchmarkResult ?? null);
    setErrorMsg(null);
    setNoticeMsg(null);
  }, [environmentId]);

  const queryEnvId = environmentId ?? NO_ENVIRONMENT_ID;
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const servers = useAtomValue(serverEnvironment.inferenceServersValueAtom(queryEnvId));
  const hardwareResult = useAtomValue(computerHardwareAtom(queryEnvId));
  const hardware = environmentId ? AsyncResult.getOrElse(hardwareResult, () => null) : null;
  const hasReadScope = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const hasOperateScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const connected =
    environmentId !== null &&
    connectedEnvironments.some(
      (entry) => entry.environmentId === environmentId && entry.connectionState === "connected",
    );
  const canRead = connected && hasReadScope;
  const canOperate = connected && hasOperateScope;

  const getTelemetryCmd = useAtomCommand(serverEnvironment.getLocalComputeTelemetry, {
    reportFailure: false,
  });
  const switchModelCmd = useAtomCommand(serverEnvironment.switchLocalComputeModel, {
    reportFailure: false,
  });
  const unloadModelCmd = useAtomCommand(serverEnvironment.unloadLocalComputeModel, {
    reportFailure: false,
  });
  const updatePolicyCmd = useAtomCommand(serverEnvironment.updateTaskRoutingPolicy, {
    reportFailure: false,
  });
  const routeTaskCmd = useAtomCommand(serverEnvironment.routeLocalComputeTask, {
    reportFailure: false,
  });
  const benchmarkCmd = useAtomCommand(serverEnvironment.benchmarkLocalComputeModels, {
    reportFailure: false,
  });

  const serverSnapshots = useMemo<ReadonlyArray<InferenceServerSnapshot>>(
    () => (environmentId ? (servers ?? []) : []),
    [environmentId, servers],
  );
  const availableModels = useMemo(
    () => deriveAvailableLocalModelsFromServers(serverSnapshots),
    [serverSnapshots],
  );

  const syncCache = useCallback(
    (patch: Partial<CachedLocalComputeState>) => {
      if (!environmentId) return;
      const existing = localComputeCacheByEnvironment.get(environmentId);
      localComputeCacheByEnvironment.set(environmentId, {
        snapshot: patch.snapshot !== undefined ? patch.snapshot : (existing?.snapshot ?? null),
        policy: patch.policy ?? existing?.policy ?? DEFAULT_TASK_ROUTING_POLICY,
        activeModel:
          patch.activeModel !== undefined ? patch.activeModel : (existing?.activeModel ?? null),
        latestReceipt:
          patch.latestReceipt !== undefined
            ? patch.latestReceipt
            : (existing?.latestReceipt ?? null),
        benchmarkResult:
          patch.benchmarkResult !== undefined
            ? patch.benchmarkResult
            : (existing?.benchmarkResult ?? null),
        lastUpdatedAt: Date.now(),
      });
    },
    [environmentId],
  );

  const refresh = useCallback(async () => {
    if (!environmentId || !canRead) return false;
    setLoading(true);
    setErrorMsg(null);
    try {
      const result = await getTelemetryCmd({ environmentId, input: {} });
      if (AsyncResult.isFailure(result)) {
        const err = squashAtomCommandFailure(result);
        setErrorMsg(errorMessage(err, "Unable to read local compute telemetry."));
        return false;
      }
      const remote = result.value;
      setLiveSnapshot(remote);
      setPolicy(remote.policy);
      setActiveModel(remote.activeModel);
      setLatestReceipt(remote.latestReceipt);
      syncCache({
        snapshot: remote,
        policy: remote.policy,
        activeModel: remote.activeModel,
        latestReceipt: remote.latestReceipt,
      });
      return true;
    } finally {
      setLoading(false);
    }
  }, [canRead, environmentId, getTelemetryCmd, syncCache]);

  useEffect(() => {
    if (!autoFetch || !environmentId || !canRead) return;
    void refresh();
  }, [autoFetch, canRead, environmentId, refresh]);

  const snapshot = useMemo(
    () =>
      resolveEffectiveLocalComputeSnapshot({
        liveSnapshot,
        policy,
        activeModel,
        latestReceipt,
        availableModels,
        hardwareTotalBytes: hardware?.totalMemoryBytes,
        hardwareChip: hardware?.chip,
        hardwareUnifiedMemory: hardware?.unifiedMemory,
      }),
    [
      activeModel,
      availableModels,
      hardware?.chip,
      hardware?.totalMemoryBytes,
      hardware?.unifiedMemory,
      latestReceipt,
      liveSnapshot,
      policy,
    ],
  );

  const inferenceServersById = useMemo(() => {
    const map: Record<string, { readonly enabled: boolean; readonly baseUrl: string }> = {};
    for (const server of serverSnapshots) {
      map[server.id] = { enabled: server.enabled, baseUrl: server.baseUrl };
    }
    return map;
  }, [serverSnapshots]);

  const hasLocalInference =
    snapshot.isLocal ||
    snapshot.availableModels.length > 0 ||
    snapshot.loadedModels.length > 0 ||
    serverSnapshots.some(
      (s) => s.enabled && s.status === "ready" && isPrivateNetworkAddress(s.baseUrl),
    );

  const switchModel = useCallback(
    async (serverId: InferenceServerId, modelId: string, lane?: TaskLane) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to switch local models.");
        return false;
      }
      setBusy(true);
      setErrorMsg(null);
      setNoticeMsg(null);
      try {
        const result = await switchModelCmd({
          environmentId,
          input: { serverId, modelId, ...(lane !== undefined ? { lane } : {}) },
        });
        if (AsyncResult.isFailure(result)) {
          setErrorMsg(errorMessage(squashAtomCommandFailure(result), `Failed to load ${modelId}.`));
          return false;
        }
        const value = result.value;
        setActiveModel(value.activeModel);
        setPolicy(value.policy);
        setLatestReceipt(value.receipt);
        setLiveSnapshot((prev) =>
          prev
            ? {
                ...prev,
                activeModel: value.activeModel,
                policy: value.policy,
                latestReceipt: value.receipt,
              }
            : prev,
        );
        syncCache({
          activeModel: value.activeModel,
          policy: value.policy,
          latestReceipt: value.receipt,
        });
        setNoticeMsg(`Active model set to ${modelId}.`);
        void refresh();
        return true;
      } finally {
        setBusy(false);
      }
    },
    [canOperate, environmentId, refresh, switchModelCmd, syncCache],
  );

  const unloadModel = useCallback(
    async (serverId: InferenceServerId, modelId: string) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to unload models.");
        return false;
      }
      const key = `${serverId}:${modelId}`;
      setUnloadingKey(key);
      setBusy(true);
      setErrorMsg(null);
      setNoticeMsg(null);
      try {
        const result = await unloadModelCmd({
          environmentId,
          input: { serverId, modelId },
        });
        if (AsyncResult.isFailure(result)) {
          setErrorMsg(
            errorMessage(squashAtomCommandFailure(result), `Could not unload ${modelId}.`),
          );
          return false;
        }
        const value = result.value;
        setLiveSnapshot((prev) =>
          prev
            ? {
                ...prev,
                loadedModels: prev.loadedModels.filter(
                  (m) => !(m.serverId === serverId && m.modelId === modelId),
                ),
              }
            : prev,
        );
        setNoticeMsg(value.message || `Unloaded ${modelId} (keep_alive=0).`);
        await refresh();
        return value.unloaded;
      } finally {
        setUnloadingKey(null);
        setBusy(false);
      }
    },
    [canOperate, environmentId, refresh, unloadModelCmd],
  );

  const unloadAllModels = useCallback(async () => {
    const models = snapshot.loadedModels;
    if (!environmentId || !canOperate || models.length === 0) return 0;
    setBusy(true);
    setErrorMsg(null);
    let unloadedCount = 0;
    try {
      for (const loaded of models) {
        const ok = await unloadModel(loaded.serverId, loaded.modelId);
        if (ok) unloadedCount += 1;
      }
      if (unloadedCount > 0) {
        setNoticeMsg(`Unloaded ${unloadedCount} model${unloadedCount === 1 ? "" : "s"} from RAM.`);
      }
      return unloadedCount;
    } finally {
      setBusy(false);
    }
  }, [canOperate, environmentId, snapshot.loadedModels, unloadModel]);

  const updatePolicy = useCallback(
    async (patch: TaskRoutingPolicyPatch) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to update JEV routing policy.");
        return false;
      }
      setBusy(true);
      setErrorMsg(null);
      setNoticeMsg(null);
      const previous = policy;
      const optimistic = mergeTaskRoutingPolicyPatch(previous, patch);
      setPolicy(optimistic);
      syncCache({ policy: optimistic });
      try {
        const result = await updatePolicyCmd({ environmentId, input: patch });
        if (AsyncResult.isFailure(result)) {
          setPolicy(previous);
          syncCache({ policy: previous });
          setErrorMsg(
            errorMessage(squashAtomCommandFailure(result), "Failed to update JEV policy."),
          );
          return false;
        }
        const saved = result.value.policy;
        setPolicy(saved);
        setLiveSnapshot((prev) => (prev ? { ...prev, policy: saved } : prev));
        syncCache({ policy: saved });
        setNoticeMsg("Updated JEV routing policy.");
        return true;
      } finally {
        setBusy(false);
      }
    },
    [canOperate, environmentId, policy, syncCache, updatePolicyCmd],
  );

  const previewRoute = useCallback(
    async (prompt: string, hasImageAttachments = false) => {
      if (!environmentId || !canOperate) {
        const receipt = previewJevRouteLocally(
          prompt,
          snapshot.policy,
          snapshot.availableModels,
          snapshot.memory.usedGb,
          snapshot.tokensPerSecond,
          hasImageAttachments,
          { timestamp: new Date().toISOString() },
        );
        setLatestReceipt(receipt);
        syncCache({ latestReceipt: receipt });
        return receipt;
      }
      setBusy(true);
      setErrorMsg(null);
      try {
        const result = await routeTaskCmd({
          environmentId,
          input: { prompt, hasImageAttachments },
        });
        if (AsyncResult.isFailure(result)) {
          const fallback = previewJevRouteLocally(
            prompt,
            snapshot.policy,
            snapshot.availableModels,
            snapshot.memory.usedGb,
            snapshot.tokensPerSecond,
            hasImageAttachments,
            { timestamp: new Date().toISOString() },
          );
          setLatestReceipt(fallback);
          syncCache({ latestReceipt: fallback });
          return fallback;
        }
        const receipt = result.value.receipt;
        setLatestReceipt(receipt);
        setLiveSnapshot((prev) => (prev ? { ...prev, latestReceipt: receipt } : prev));
        syncCache({ latestReceipt: receipt });
        return receipt;
      } finally {
        setBusy(false);
      }
    },
    [
      canOperate,
      environmentId,
      routeTaskCmd,
      snapshot.availableModels,
      snapshot.memory.usedGb,
      snapshot.policy,
      snapshot.tokensPerSecond,
      syncCache,
    ],
  );

  const runBenchmark = useCallback(
    async (input?: BenchmarkLocalModelsInput) => {
      if (!environmentId || !canOperate) {
        setErrorMsg("Connect with operate permission to benchmark local models.");
        return null;
      }
      setBenchmarking(true);
      setErrorMsg(null);
      setNoticeMsg(null);
      try {
        const result = await benchmarkCmd({
          environmentId,
          input: { maxModels: 6, ...(input ?? {}) },
        });
        if (AsyncResult.isFailure(result)) {
          setErrorMsg(
            errorMessage(
              squashAtomCommandFailure(result),
              "Local model benchmark could not complete.",
            ),
          );
          return null;
        }
        const value = result.value;
        setBenchmarkResult(value);
        if (value.appliedPolicy) {
          setPolicy(value.appliedPolicy);
          setLiveSnapshot((prev) => (prev ? { ...prev, policy: value.appliedPolicy! } : prev));
          syncCache({ policy: value.appliedPolicy, benchmarkResult: value });
        } else {
          syncCache({ benchmarkResult: value });
        }
        setNoticeMsg(
          `Benchmarked ${value.entries.length} model${value.entries.length === 1 ? "" : "s"} ($0 local run).`,
        );
        void refresh();
        return value;
      } finally {
        setBenchmarking(false);
      }
    },
    [benchmarkCmd, canOperate, environmentId, refresh, syncCache],
  );

  const applyBenchmarkLanes = useCallback(async () => {
    if (!benchmarkResult) return false;
    return await updatePolicy(buildAutoTunePolicyPatch(benchmarkResult.recommendedLaneModels));
  }, [benchmarkResult, updatePolicy]);

  const clearMessages = useCallback(() => {
    setErrorMsg(null);
    setNoticeMsg(null);
  }, []);

  return {
    environmentId,
    connected,
    canRead,
    canOperate,
    hasLocalInference,
    inferenceServersById,
    snapshot,
    loading,
    busy,
    benchmarking,
    unloadingKey,
    benchmarkResult,
    errorMessage: errorMsg,
    noticeMessage: noticeMsg,
    refresh,
    switchModel,
    unloadModel,
    unloadAllModels,
    updatePolicy,
    previewRoute,
    runBenchmark,
    applyBenchmarkLanes,
    clearMessages,
  };
}
