import {
  TASK_LANES,
  TASK_ROUTING_WS_METHODS,
  type BenchmarkLocalModelsInput,
  type BenchmarkLocalModelsResult,
  type EnvironmentId,
  type LocalModelBenchmarkEntry,
  type TaskLane,
  type TaskRoutingLaneModels,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CheckCircle2Icon,
  GaugeIcon,
  Loader2Icon,
  MemoryStickIcon,
  PlayIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";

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

export const LANE_DISPLAY_LABEL: Record<TaskLane, string> = {
  quick: "Quick",
  code: "Code",
  deep: "Deep",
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
}

export interface LocalModelBenchmarkPanelProps {
  readonly environmentId: EnvironmentId | null;
  readonly canOperate: boolean;
  /** Optional injected RPC client for deterministic unit testing. */
  readonly rpcClient?: LocalModelBenchmarkRpcClient;
  /** Optional initial benchmark result (useful for previews & testing). */
  readonly initialResult?: BenchmarkLocalModelsResult | null;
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

/**
 * Local Model Benchmark & JEV Lane Auto-Tuner panel for Settings -> Local Models.
 * Styled in Alstead Slate (`#141e28` / `#edf1f5`) with hard $0 loopback-only safety guarantees.
 */
export function LocalModelBenchmarkPanel({
  environmentId,
  canOperate,
  rpcClient,
  initialResult = null,
}: LocalModelBenchmarkPanelProps) {
  const runBenchmarkRpc = useAtomCommand(localComputeBenchmarkModelsCommand, {
    reportFailure: false,
  });
  const updatePolicyRpc = useAtomCommand(localComputeUpdateRoutingPolicyCommand, {
    reportFailure: false,
  });

  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<BenchmarkLocalModelsResult | null>(initialResult);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [appliedConfirmation, setAppliedConfirmation] = useState<string | null>(null);

  const canRun = canOperate && (rpcClient !== undefined || environmentId !== null) && !running;

  const canApplyLanes = useMemo(
    () =>
      canOperate &&
      (rpcClient !== undefined || environmentId !== null) &&
      !running &&
      !applying &&
      hasRecommendedLanes(result?.recommendedLaneModels),
    [applying, canOperate, environmentId, result, rpcClient, running],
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

  const handleApplyLanes = useCallback(async () => {
    if (!canApplyLanes || result === null) return;
    setErrorMessage(null);
    setApplying(true);
    try {
      const patch: TaskRoutingPolicyPatch = {
        enabled: true,
        mode: "auto-jev",
        laneModels: result.recommendedLaneModels,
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
  }, [canApplyLanes, environmentId, result, rpcClient, updatePolicyRpc]);

  const recommendedSummary = useMemo(() => {
    if (result === null) return [];
    return TASK_LANES.flatMap((lane) => {
      const assignment = result.recommendedLaneModels[lane];
      return assignment !== undefined ? [{ lane, modelId: assignment.modelId }] : [];
    });
  }, [result]);

  return (
    <SettingsSection
      title="Local Model Benchmark & JEV Lane Auto-Tuner"
      icon={<GaugeIcon className="size-4 text-foreground" />}
    >
      <div
        data-slot="local-model-benchmark-panel"
        aria-busy={running || applying}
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
              Measures real streaming TTFT and decode speed across ready loopback models one at a
              time, unloads each model immediately after its run, and computes optimal Quick, Code,
              Deep, and Vision JEV lanes.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              disabled={!canRun}
              onClick={() => void handleRunBenchmark()}
            >
              {running ? (
                <>
                  <Loader2Icon className="size-3.5 animate-spin" data-slot="benchmark-spinner" />
                  Benchmarking…
                </>
              ) : (
                <>
                  <PlayIcon className="size-3.5" />
                  Run $0 Local Benchmark
                </>
              )}
            </Button>
          </div>
        </div>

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

        {result !== null ? (
          <div className="mt-4 space-y-3">
            {result.entries.length === 0 ? (
              <p className="rounded-lg border border-border bg-background/60 px-3 py-2.5 text-xs text-muted-foreground">
                No ready local loopback models were found to benchmark. Start Ollama or LM Studio on
                localhost and try again.
              </p>
            ) : (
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
                    {result.entries.map((entry) => (
                      <tr key={`${entry.serverId}:${entry.modelId}`} className="align-middle">
                        <td className="px-3 py-2">
                          <div className="font-mono text-xs font-medium text-foreground">
                            {entry.modelId}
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
                              result.recommendedLaneModels,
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
            )}

            <div className="flex flex-col gap-2.5 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span className="font-mono">$0.00</span>
                <span>·</span>
                <span className="font-mono tabular-nums">
                  {(result.totalDurationMs / 1000).toFixed(1)}s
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
      </div>
    </SettingsSection>
  );
}
