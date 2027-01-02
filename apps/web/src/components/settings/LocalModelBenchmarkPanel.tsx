import {
  BENCHMARK_CATEGORIES,
  TASK_LANES,
  TASK_ROUTING_WS_METHODS,
  type BenchmarkCategory,
  type BenchmarkCategoryResult,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type BenchmarkRunIdInput,
  type BenchmarkRunState,
  type EnvironmentId,
  type ListBenchmarkHistoryInput,
  type ListBenchmarkHistoryResult,
  type LocalModelBenchmarkEntry,
  type StartBenchmarkRunInput,
  type TaskLane,
  type TaskRoutingLaneModels,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "@alstead/contracts";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import {
  CheckCircle2Icon,
  GaugeIcon,
  HistoryIcon,
  Loader2Icon,
  MemoryStickIcon,
  PauseCircleIcon,
  PlayIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { updateCachedLocalComputePolicy } from "../LocalComputeBar";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

const GIB = 1024 ** 3;

const localComputeBenchmarkModelsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:benchmark-models",
  tag: TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels,
});

const localComputeUpdateRoutingPolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:update-routing-policy",
  tag: TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy,
});

const localComputeStartBenchmarkRunCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:start-benchmark-run",
  tag: TASK_ROUTING_WS_METHODS.localComputeStartBenchmarkRun,
});

const localComputeStopBenchmarkRunCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:stop-benchmark-run",
  tag: TASK_ROUTING_WS_METHODS.localComputeStopBenchmarkRun,
});

const localComputeResumeBenchmarkRunCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:resume-benchmark-run",
  tag: TASK_ROUTING_WS_METHODS.localComputeResumeBenchmarkRun,
});

const localComputeListBenchmarkHistoryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:list-benchmark-history",
  tag: TASK_ROUTING_WS_METHODS.localComputeListBenchmarkHistory,
});

export const LANE_DISPLAY_LABEL: Record<TaskLane, string> = {
  quick: "Quick",
  code: "Code",
  deep: "Deep",
  vision: "Vision",
};

export const BENCHMARK_CATEGORY_LABEL: Record<BenchmarkCategory, string> = {
  speed: "Speed",
  coding: "Coding",
  tools: "Using tools",
  long_doc: "Long docs",
  everyday: "Everyday",
  vision: "Vision",
};

const LANE_BADGE_VARIANT: Record<TaskLane, "info" | "success" | "warning" | "secondary"> = {
  quick: "success",
  code: "info",
  deep: "warning",
  vision: "secondary",
};

export interface LocalModelBenchmarkRpcClient {
  readonly benchmarkModels: (
    input: BenchmarkLocalModelsInput,
  ) => Promise<BenchmarkLocalModelsResult>;
  readonly updateRoutingPolicy: (
    patch: TaskRoutingPolicyPatch,
  ) => Promise<{ readonly policy: TaskRoutingPolicy }>;
  readonly startBenchmarkRun?: (input: StartBenchmarkRunInput) => Promise<BenchmarkRunState>;
  readonly stopBenchmarkRun?: (input: BenchmarkRunIdInput) => Promise<BenchmarkRunState>;
  readonly resumeBenchmarkRun?: (input: BenchmarkRunIdInput) => Promise<BenchmarkRunState>;
  readonly listBenchmarkHistory?: (
    input: ListBenchmarkHistoryInput,
  ) => Promise<ListBenchmarkHistoryResult>;
}

export interface LocalModelBenchmarkPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly canOperate: boolean;
  readonly computerId?: string;
  readonly computerLabel?: string;
  /** Optional injected RPC client for deterministic unit testing. */
  readonly rpcClient?: LocalModelBenchmarkRpcClient;
  /** Optional initial benchmark result (useful for previews & testing). */
  readonly initialResult?: BenchmarkLocalModelsResult | null;
  /** Optional initial persisted benchmark runs (useful for previews & testing). */
  readonly initialHistory?: ReadonlyArray<BenchmarkRunState>;
}

export function formatBenchmarkSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return "—";
  }
  const gb = sizeBytes / GIB;
  return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
}

export function formatBenchmarkTtft(ttftMs: number | null): string {
  if (ttftMs === null || !Number.isFinite(ttftMs)) return "—";
  return `${Math.round(ttftMs)} ms`;
}

export function formatBenchmarkSpeed(tokensPerSecond: number | null): string {
  if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond)) return "—";
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

export function hasRecommendedLanes(laneModels: TaskRoutingLaneModels | undefined): boolean {
  if (laneModels === undefined) return false;
  return TASK_LANES.some((lane) => laneModels[lane] !== undefined);
}

export function recommendedLanesForEntry(
  entry: LocalModelBenchmarkEntry,
  laneModels: TaskRoutingLaneModels,
): ReadonlyArray<TaskLane> {
  if (entry.status !== "ok") return [];
  const matched = TASK_LANES.filter((lane) => {
    const assigned = laneModels[lane];
    return (
      assigned !== undefined &&
      assigned.serverId === entry.serverId &&
      assigned.modelId === entry.modelId
    );
  });
  if (matched.length > 0) return matched;
  return entry.recommendedLane !== null ? [entry.recommendedLane] : [];
}

function commandErrorMessage(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function runStateToResult(run: BenchmarkRunState): BenchmarkLocalModelsResult {
  const startMs = Date.parse(run.startedAt);
  const endMs = Date.parse(run.completedAt ?? run.updatedAt);
  const totalDurationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
  return {
    startedAt: run.startedAt,
    completedAt: run.completedAt ?? run.updatedAt,
    totalDurationMs,
    costUsd: 0,
    entries: run.entries,
    recommendedLaneModels: run.recommendedLaneModels,
  };
}

function StatusCell({ entry }: { readonly entry: LocalModelBenchmarkEntry }) {
  if (entry.status === "ok") {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <Badge variant="success" size="sm">
          OK
        </Badge>
        {entry.unloadedAfterRun ? (
          <Badge variant="outline" size="sm">
            <MemoryStickIcon className="size-3" />
            Unloaded
          </Badge>
        ) : null}
      </span>
    );
  }
  if (entry.status === "skipped") {
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <Badge variant="warning" size="sm">
          Skipped
        </Badge>
        {entry.error ? (
          <span className="max-w-52 text-2xs leading-snug text-muted-foreground">
            {entry.error}
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <span className="inline-flex items-center gap-1.5">
        <Badge variant="error" size="sm">
          Error
        </Badge>
        {entry.unloadedAfterRun ? (
          <Badge variant="outline" size="sm">
            Unloaded
          </Badge>
        ) : null}
      </span>
      {entry.error ? (
        <span className="max-w-52 text-2xs leading-snug text-destructive-foreground">
          {entry.error}
        </span>
      ) : null}
    </span>
  );
}

function CategoryScoreCell({ result }: { readonly result: BenchmarkCategoryResult | undefined }) {
  if (result === undefined) {
    return <span className="text-muted-foreground/50">—</span>;
  }
  if (result.status === "skipped") {
    return (
      <Badge variant="outline" size="sm" title={result.detail}>
        Skipped
      </Badge>
    );
  }
  if (result.status === "error" || result.score === null) {
    return (
      <Badge variant="error" size="sm" title={result.detail}>
        Err
      </Badge>
    );
  }
  const variant = result.score >= 80 ? "success" : result.score >= 50 ? "warning" : "error";
  return (
    <Badge variant={variant} size="sm" title={result.detail}>
      <span className="tabular-nums">{Math.round(result.score)}</span>
    </Badge>
  );
}

/**
 * Local Model Benchmark & JEV Lane Auto-Tuner panel for Settings -> Local Models.
 * Supports quick $0 speed probe plus 6-category real-work benchmarks (`Speed`, `Coding`,
 * `Using tools`, `Long docs`, `Everyday`, `Vision`), saved per computer with Stop & Resume.
 */
export function LocalModelBenchmarkPanel({
  environmentId,
  canOperate,
  computerId,
  computerLabel,
  rpcClient,
  initialResult = null,
  initialHistory = [],
}: LocalModelBenchmarkPanelProps) {
  const runBenchmarkRpc = useAtomCommand(localComputeBenchmarkModelsCommand, {
    reportFailure: false,
  });
  const updatePolicyRpc = useAtomCommand(localComputeUpdateRoutingPolicyCommand, {
    reportFailure: false,
  });
  const startRunRpc = useAtomCommand(localComputeStartBenchmarkRunCommand, {
    reportFailure: false,
  });
  const stopRunRpc = useAtomCommand(localComputeStopBenchmarkRunCommand, {
    reportFailure: false,
  });
  const resumeRunRpc = useAtomCommand(localComputeResumeBenchmarkRunCommand, {
    reportFailure: false,
  });
  const listHistoryRpc = useAtomCommand(localComputeListBenchmarkHistoryCommand, {
    reportFailure: false,
  });

  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<BenchmarkLocalModelsResult | null>(initialResult);
  const [history, setHistory] = useState<ReadonlyArray<BenchmarkRunState>>(initialHistory);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    initialHistory[0]?.runId ?? null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [appliedConfirmation, setAppliedConfirmation] = useState<string | null>(null);

  const activeRun = useMemo(
    () =>
      history.find((run) => run.runId === selectedRunId) ??
      history.find((run) => run.status === "running") ??
      history[0] ??
      null,
    [history, selectedRunId],
  );

  const isSuiteRunning = activeRun?.status === "running";
  const canRun =
    canOperate &&
    (rpcClient !== undefined || environmentId !== null) &&
    !running &&
    !isSuiteRunning;
  const canRunSuite =
    canRun &&
    (rpcClient === undefined || rpcClient.startBenchmarkRun !== undefined) &&
    (rpcClient !== undefined || environmentId !== null);

  const refreshHistory = useCallback(async () => {
    const input: ListBenchmarkHistoryInput = {
      ...(computerId !== undefined ? { computerId } : {}),
      limit: 10,
    };
    try {
      if (rpcClient?.listBenchmarkHistory !== undefined) {
        const res = await rpcClient.listBenchmarkHistory(input);
        setHistory(res.runs);
        return res.runs;
      }
      if (rpcClient === undefined && environmentId !== null) {
        const cmdRes = await listHistoryRpc({ environmentId, input });
        if (cmdRes._tag === "Success") {
          setHistory(cmdRes.value.runs);
          return cmdRes.value.runs;
        }
      }
    } catch {
      // Non-fatal background history poll failure.
    }
    return null;
  }, [computerId, environmentId, listHistoryRpc, rpcClient]);

  // Initial history load when connected to an environment without injected static initialHistory.
  useEffect(() => {
    if (initialHistory.length > 0) return;
    if (rpcClient !== undefined && rpcClient.listBenchmarkHistory === undefined) return;
    if (rpcClient === undefined && environmentId === null) return;
    void refreshHistory();
  }, [environmentId, initialHistory.length, refreshHistory, rpcClient]);

  // Poll history while a 6-category benchmark run is running.
  useEffect(() => {
    if (!isSuiteRunning) return;
    const id = setInterval(() => {
      void refreshHistory();
    }, 1000);
    return () => clearInterval(id);
  }, [isSuiteRunning, refreshHistory]);

  const effectiveResult = useMemo(() => {
    if (result !== null) return result;
    if (activeRun !== null) return runStateToResult(activeRun);
    return null;
  }, [activeRun, result]);

  const hasCategoryMatrix = useMemo(
    () =>
      effectiveResult?.entries.some(
        (entry) => entry.categoryResults !== undefined && entry.categoryResults.length > 0,
      ) ?? false,
    [effectiveResult],
  );

  const canApplyLanes = useMemo(
    () =>
      canOperate &&
      (rpcClient !== undefined || environmentId !== null) &&
      !running &&
      !isSuiteRunning &&
      !applying &&
      hasRecommendedLanes(effectiveResult?.recommendedLaneModels),
    [applying, canOperate, effectiveResult, environmentId, isSuiteRunning, rpcClient, running],
  );

  const handleRunBenchmark = useCallback(async () => {
    if (!canRun) return;
    setErrorMessage(null);
    setAppliedConfirmation(null);
    setRunning(true);
    try {
      const input: BenchmarkLocalModelsInput = { maxModels: 6, autoApplyLanes: false };
      if (rpcClient !== undefined) {
        const benchmark = await rpcClient.benchmarkModels(input);
        setResult(benchmark);
      } else if (environmentId !== null) {
        const cmdResult = await runBenchmarkRpc({ environmentId, input });
        if (cmdResult._tag === "Success") {
          setResult(cmdResult.value);
        } else if (!isAtomCommandInterrupted(cmdResult)) {
          setErrorMessage(
            commandErrorMessage(cmdResult, "Could not complete local model benchmark."),
          );
        }
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not complete local model benchmark.",
      );
    } finally {
      setRunning(false);
    }
  }, [canRun, environmentId, rpcClient, runBenchmarkRpc]);

  const handleStartRealWorkSuite = useCallback(async () => {
    if (!canRunSuite) return;
    setErrorMessage(null);
    setAppliedConfirmation(null);
    const input: StartBenchmarkRunInput = {
      maxModels: 6,
      categories: [...BENCHMARK_CATEGORIES],
      autoApplyLanes: false,
      ...(computerId !== undefined ? { computerId } : {}),
      ...(computerLabel !== undefined ? { computerLabel } : {}),
    };
    try {
      if (rpcClient?.startBenchmarkRun !== undefined) {
        const started = await rpcClient.startBenchmarkRun(input);
        setResult(null);
        setSelectedRunId(started.runId);
        setHistory((prev) => [started, ...prev.filter((r) => r.runId !== started.runId)]);
      } else if (environmentId !== null) {
        const cmdRes = await startRunRpc({ environmentId, input });
        if (cmdRes._tag === "Success") {
          const started = cmdRes.value;
          setResult(null);
          setSelectedRunId(started.runId);
          setHistory((prev) => [started, ...prev.filter((r) => r.runId !== started.runId)]);
        } else if (!isAtomCommandInterrupted(cmdRes)) {
          setErrorMessage(
            commandErrorMessage(cmdRes, "Could not start 6-category real-work benchmark."),
          );
        }
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not start 6-category real-work benchmark.",
      );
    }
  }, [canRunSuite, computerId, computerLabel, environmentId, rpcClient, startRunRpc]);

  const handleStopRun = useCallback(
    async (runId: string) => {
      if (!canOperate || stopping) return;
      setErrorMessage(null);
      setStopping(true);
      try {
        if (rpcClient?.stopBenchmarkRun !== undefined) {
          const stopped = await rpcClient.stopBenchmarkRun({ runId });
          setHistory((prev) => prev.map((r) => (r.runId === runId ? stopped : r)));
        } else if (environmentId !== null) {
          const cmdRes = await stopRunRpc({ environmentId, input: { runId } });
          if (cmdRes._tag === "Success") {
            const stopped = cmdRes.value;
            setHistory((prev) => prev.map((r) => (r.runId === runId ? stopped : r)));
          } else if (!isAtomCommandInterrupted(cmdRes)) {
            setErrorMessage(commandErrorMessage(cmdRes, "Could not stop benchmark run."));
          }
        }
      } catch (err) {
        setErrorMessage(
          err instanceof Error && err.message.trim()
            ? err.message
            : "Could not stop benchmark run.",
        );
      } finally {
        setStopping(false);
      }
    },
    [canOperate, environmentId, rpcClient, stopRunRpc, stopping],
  );

  const handleResumeRun = useCallback(
    async (runId: string) => {
      if (!canOperate || isSuiteRunning || running) return;
      setErrorMessage(null);
      setAppliedConfirmation(null);
      try {
        if (rpcClient?.resumeBenchmarkRun !== undefined) {
          const resumed = await rpcClient.resumeBenchmarkRun({ runId });
          setResult(null);
          setSelectedRunId(resumed.runId);
          setHistory((prev) => prev.map((r) => (r.runId === runId ? resumed : r)));
        } else if (environmentId !== null) {
          const cmdRes = await resumeRunRpc({ environmentId, input: { runId } });
          if (cmdRes._tag === "Success") {
            const resumed = cmdRes.value;
            setResult(null);
            setSelectedRunId(resumed.runId);
            setHistory((prev) => prev.map((r) => (r.runId === runId ? resumed : r)));
          } else if (!isAtomCommandInterrupted(cmdRes)) {
            setErrorMessage(commandErrorMessage(cmdRes, "Could not resume benchmark run."));
          }
        }
      } catch (err) {
        setErrorMessage(
          err instanceof Error && err.message.trim()
            ? err.message
            : "Could not resume benchmark run.",
        );
      }
    },
    [canOperate, environmentId, isSuiteRunning, resumeRunRpc, rpcClient, running],
  );

  const handleApplyLanes = useCallback(async () => {
    if (!canApplyLanes || effectiveResult === null) return;
    setErrorMessage(null);
    setApplying(true);
    try {
      const patch: TaskRoutingPolicyPatch = {
        enabled: true,
        mode: "auto-jev",
        laneModels: effectiveResult.recommendedLaneModels,
      };
      if (rpcClient !== undefined) {
        const updated = await rpcClient.updateRoutingPolicy(patch);
        updateCachedLocalComputePolicy(environmentId, updated.policy);
        setAppliedConfirmation("Optimal JEV lanes applied (Auto-JEV routing active).");
      } else if (environmentId !== null) {
        const cmdResult = await updatePolicyRpc({ environmentId, input: patch });
        if (cmdResult._tag === "Success") {
          updateCachedLocalComputePolicy(environmentId, cmdResult.value.policy);
          setAppliedConfirmation("Optimal JEV lanes applied (Auto-JEV routing active).");
        } else if (!isAtomCommandInterrupted(cmdResult)) {
          setErrorMessage(commandErrorMessage(cmdResult, "Could not apply JEV lane assignments."));
        }
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not apply JEV lane assignments.",
      );
    } finally {
      setApplying(false);
    }
  }, [canApplyLanes, effectiveResult, environmentId, rpcClient, updatePolicyRpc]);

  const recommendedSummary = useMemo(() => {
    if (effectiveResult === null) return [];
    return TASK_LANES.flatMap((lane) => {
      const assignment = effectiveResult.recommendedLaneModels[lane];
      return assignment !== undefined ? [{ lane, modelId: assignment.modelId }] : [];
    });
  }, [effectiveResult]);

  return (
    <SettingsSection
      title="Local Model Benchmark & JEV Lane Auto-Tuner"
      icon={<GaugeIcon className="size-4 text-foreground" />}
    >
      <div
        data-slot="local-model-benchmark-panel"
        aria-busy={running || isSuiteRunning || applying}
        className="rounded-xl border border-border bg-card p-4 text-foreground shadow-xs"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" data-slot="benchmark-safety-badge">
                <ShieldCheckIcon className="size-3.5" />
                $0 Local · Sequential 1-at-a-time · Auto-Unloads RAM
              </Badge>
            </div>
            <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">
              Measures speed, isolated coding tests, tool calls, long-document recall, everyday
              instruction following, and vision across ready loopback models one at a time, persists
              results per computer, and supports Stop &amp; Resume.
            </p>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {BENCHMARK_CATEGORIES.map((category) => (
                <Badge key={category} variant="secondary" size="sm">
                  {BENCHMARK_CATEGORY_LABEL[category]}
                </Badge>
              ))}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isSuiteRunning && activeRun !== null ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canOperate || stopping}
                onClick={() => void handleStopRun(activeRun.runId)}
              >
                <PauseCircleIcon className="size-3.5" />
                Stop &amp; keep completed
              </Button>
            ) : (
              <>
                {activeRun?.status === "stopped" &&
                (rpcClient === undefined || rpcClient.resumeBenchmarkRun !== undefined) ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canOperate || running}
                    onClick={() => void handleResumeRun(activeRun.runId)}
                  >
                    <RotateCwIcon className="size-3.5" />
                    Resume
                  </Button>
                ) : null}
                {rpcClient === undefined || rpcClient.startBenchmarkRun !== undefined ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canRunSuite}
                    onClick={() => void handleStartRealWorkSuite()}
                  >
                    <PlayIcon className="size-3.5" />
                    Run Real-Work Suite
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="default"
                  disabled={!canRun}
                  onClick={() => void handleRunBenchmark()}
                >
                  {running ? (
                    <>
                      <Loader2Icon
                        className="size-3.5 animate-spin"
                        data-slot="benchmark-spinner"
                      />
                      Benchmarking…
                    </>
                  ) : (
                    <>
                      <PlayIcon className="size-3.5" />
                      Run $0 Local Benchmark
                    </>
                  )}
                </Button>
              </>
            )}
          </div>
        </div>

        {activeRun !== null ? (
          <div
            data-slot="benchmark-active-run-status"
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/50 px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant={
                  activeRun.status === "completed"
                    ? "success"
                    : activeRun.status === "running"
                      ? "info"
                      : "warning"
                }
                size="sm"
              >
                {activeRun.status === "completed"
                  ? "Completed"
                  : activeRun.status === "running"
                    ? "Running"
                    : "Stopped"}
              </Badge>
              <span className="font-medium text-foreground">{activeRun.computerLabel}</span>
              <span className="text-muted-foreground tabular-nums">
                {activeRun.completedModels} / {activeRun.totalModels} models
              </span>
            </div>
            {isSuiteRunning ? (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Loader2Icon className="size-3.5 animate-spin" />
                Saving progress after each category…
              </span>
            ) : null}
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
          >
            <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {appliedConfirmation ? (
          <div
            role="status"
            aria-live="polite"
            data-slot="benchmark-applied-confirmation"
            className="mt-3 flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs font-medium text-success-foreground"
          >
            <CheckCircle2Icon className="size-3.5 shrink-0" />
            <span>{appliedConfirmation}</span>
          </div>
        ) : null}

        {effectiveResult !== null ? (
          <div className="mt-4 space-y-3">
            {effectiveResult.entries.length === 0 ? (
              <p className="rounded-lg border border-border bg-background/60 px-3 py-2.5 text-xs text-muted-foreground">
                {isSuiteRunning
                  ? "Running first model category benchmark…"
                  : "No ready local loopback models were found to benchmark. Start Ollama, LM Studio, or llama.cpp on localhost and try again."}
              </p>
            ) : (
              <>
                <div className="overflow-x-auto rounded-lg border border-border bg-background/60">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                        <th scope="col" className="px-3 py-2">
                          Model
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Size
                        </th>
                        <th scope="col" className="px-3 py-2 text-right">
                          TTFT (ms)
                        </th>
                        <th scope="col" className="px-3 py-2 text-right">
                          Speed (tok/s)
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Recommended Lane
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Status
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {effectiveResult.entries.map((entry) => (
                        <tr key={`${entry.serverId}:${entry.modelId}`} className="align-middle">
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-foreground">
                              <span>{entry.modelId}</span>
                              {entry.quantization ? (
                                <Badge variant="outline" size="sm">
                                  {entry.quantization}
                                </Badge>
                              ) : null}
                            </div>
                            <div className="text-2xs text-muted-foreground">
                              {entry.serverName}
                              {entry.engine ? ` · ${entry.engine}` : ""}
                            </div>
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-muted-foreground">
                            {formatBenchmarkSize(entry.sizeBytes)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-foreground/85">
                            {formatBenchmarkTtft(entry.ttftMs)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-medium tabular-nums text-foreground">
                            {formatBenchmarkSpeed(entry.tokensPerSecond)}
                          </td>
                          <td className="px-3 py-2">
                            {(() => {
                              const lanes = recommendedLanesForEntry(
                                entry,
                                effectiveResult.recommendedLaneModels,
                              );
                              if (lanes.length === 0) {
                                return <span className="text-muted-foreground/60">—</span>;
                              }
                              return (
                                <span className="inline-flex flex-wrap items-center gap-1">
                                  {lanes.map((lane) => (
                                    <Badge key={lane} variant={LANE_BADGE_VARIANT[lane]} size="sm">
                                      {LANE_DISPLAY_LABEL[lane]}
                                    </Badge>
                                  ))}
                                </span>
                              );
                            })()}
                          </td>
                          <td className="px-3 py-2">
                            <StatusCell entry={entry} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {hasCategoryMatrix ? (
                  <div
                    data-slot="benchmark-category-matrix"
                    className="overflow-x-auto rounded-lg border border-border bg-background/60"
                  >
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-2xs font-medium uppercase tracking-wide text-muted-foreground">
                          <th scope="col" className="px-3 py-2">
                            Model
                          </th>
                          {BENCHMARK_CATEGORIES.map((category) => (
                            <th key={category} scope="col" className="px-2 py-2 text-center">
                              {BENCHMARK_CATEGORY_LABEL[category]}
                            </th>
                          ))}
                          <th scope="col" className="px-3 py-2 text-right">
                            Overall
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/70">
                        {effectiveResult.entries.map((entry) => {
                          const byCategory = new Map(
                            (entry.categoryResults ?? []).map((r) => [r.category, r]),
                          );
                          return (
                            <tr
                              key={`matrix:${entry.serverId}:${entry.modelId}`}
                              className="align-middle"
                            >
                              <td className="px-3 py-2 font-mono text-xs text-foreground">
                                {entry.modelId}
                              </td>
                              {BENCHMARK_CATEGORIES.map((category) => (
                                <td key={category} className="px-2 py-2 text-center">
                                  <CategoryScoreCell result={byCategory.get(category)} />
                                </td>
                              ))}
                              <td className="px-3 py-2 text-right font-mono font-medium tabular-nums text-foreground">
                                {entry.overallScore !== undefined && entry.overallScore !== null
                                  ? `${Math.round(entry.overallScore)}/100`
                                  : "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </>
            )}

            <div className="flex flex-col gap-2.5 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span className="font-mono">$0.00</span>
                <span>·</span>
                <span className="font-mono tabular-nums">
                  {(effectiveResult.totalDurationMs / 1000).toFixed(1)}s
                </span>
                {recommendedSummary.length > 0 ? (
                  <>
                    <span>·</span>
                    {recommendedSummary.map(({ lane, modelId }) => (
                      <span
                        key={lane}
                        className="inline-flex items-center gap-1 rounded border border-border bg-background/70 px-1.5 py-0.5 font-mono text-2xs text-foreground"
                      >
                        <span className="font-sans font-medium">{LANE_DISPLAY_LABEL[lane]}:</span>
                        <span>{modelId}</span>
                      </span>
                    ))}
                  </>
                ) : null}
              </div>

              <Button
                size="sm"
                variant="outline"
                disabled={!canApplyLanes}
                onClick={() => void handleApplyLanes()}
              >
                {applying ? (
                  <>
                    <Loader2Icon className="size-3.5 animate-spin" />
                    Applying…
                  </>
                ) : (
                  <>
                    <SparklesIcon className="size-3.5" />
                    Apply Optimal JEV Lanes
                  </>
                )}
              </Button>
            </div>
          </div>
        ) : null}

        {history.length > 0 ? (
          <div
            data-slot="benchmark-history-list"
            className="mt-4 space-y-2 border-t border-border pt-3"
          >
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <HistoryIcon className="size-3.5 text-muted-foreground" />
              <span>Saved runs on this computer</span>
            </div>
            <ul className="space-y-1.5">
              {history.map((run) => {
                const isSelected = activeRun?.runId === run.runId;
                return (
                  <li
                    key={run.runId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background/50 px-3 py-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          run.status === "completed"
                            ? "success"
                            : run.status === "running"
                              ? "info"
                              : "warning"
                        }
                        size="sm"
                      >
                        {run.status === "completed"
                          ? "Completed"
                          : run.status === "running"
                            ? "Running"
                            : "Stopped"}
                      </Badge>
                      <span className="font-medium text-foreground">{run.computerLabel}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {run.completedModels}/{run.totalModels} models
                      </span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        {run.updatedAt.slice(0, 16).replace("T", " ")}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!isSelected ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => {
                            setResult(null);
                            setSelectedRunId(run.runId);
                          }}
                        >
                          View
                        </Button>
                      ) : null}
                      {run.status === "stopped" &&
                      (rpcClient === undefined || rpcClient.resumeBenchmarkRun !== undefined) ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!canOperate || isSuiteRunning || running}
                          onClick={() => void handleResumeRun(run.runId)}
                        >
                          Resume
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
