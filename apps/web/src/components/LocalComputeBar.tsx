import {
  DEFAULT_TASK_ROUTING_POLICY,
  TASK_ROUTING_WS_METHODS,
  type ActiveLocalModelSelection,
  type AvailableLocalModel,
  type ClusterNodeTelemetry,
  type ClusterSummarySnapshot,
  type EnvironmentId,
  type InferenceServerId,
  type InferenceServerSnapshot,
  type LocalComputeTelemetrySnapshot,
  type RouteTaskInput,
  type RouteTaskResult,
  type RoutingReceipt,
  type StakesCategory,
  type SwitchLocalModelInput,
  type SwitchLocalModelResult,
  type TaskLane,
  type TaskRoutingLaneModels,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
  type UnloadLocalModelInput,
  type UnloadLocalModelResult,
} from "@alstead/contracts";
import { createEnvironmentRpcCommand } from "@alstead/client-runtime/state/runtime";
import { lexicalStakes } from "@alstead/shared/stakesGuard";
import { useAtomValue } from "@effect/atom-react";
import {
  ChevronDownIcon,
  CpuIcon,
  PowerOffIcon,
  ServerIcon,
  ShieldAlertIcon,
  SparklesIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { TaskModelSwitcherPopover } from "./TaskModelSwitcherPopover";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const localComputeGetTelemetryCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:get-telemetry",
  tag: TASK_ROUTING_WS_METHODS.localComputeGetTelemetry,
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId }) => environmentId,
  },
});

const localComputeGetCapacitySnapshotCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:get-capacity-snapshot",
  tag: TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot,
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId }) => environmentId,
  },
});

const localComputeSwitchModelCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:switch-model",
  tag: TASK_ROUTING_WS_METHODS.localComputeSwitchModel,
});

const localComputeUnloadModelCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:unload-model",
  tag: TASK_ROUTING_WS_METHODS.localComputeUnloadModel,
});

const localComputeUpdateRoutingPolicyCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:update-routing-policy",
  tag: TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy,
});

const localComputeRouteTaskCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "local-compute:route-task",
  tag: TASK_ROUTING_WS_METHODS.localComputeRouteTask,
});

export interface LocalComputeRpcClient {
  readonly getTelemetry: () => Promise<LocalComputeTelemetrySnapshot | null>;
  readonly switchModel: (input: SwitchLocalModelInput) => Promise<SwitchLocalModelResult | null>;
  readonly unloadModel: (input: UnloadLocalModelInput) => Promise<UnloadLocalModelResult | null>;
  readonly updateRoutingPolicy: (
    patch: TaskRoutingPolicyPatch,
  ) => Promise<{ readonly policy: TaskRoutingPolicy } | null>;
  readonly routeTask: (input: RouteTaskInput) => Promise<RouteTaskResult | null>;
}

const GIB = 1024 ** 3;
const NO_SNAPSHOTS: ReadonlyArray<InferenceServerSnapshot> = [];
const POLICY_STORAGE_KEY = "alstead.jev.taskRoutingPolicy.v1";

interface CachedLocalComputeState {
  readonly liveSnapshot: LocalComputeTelemetrySnapshot | null;
  readonly policy: TaskRoutingPolicy;
  readonly activeModel: ActiveLocalModelSelection | null;
  readonly latestReceipt: RoutingReceipt | null;
  readonly tokensPerSecond: number | null;
  readonly hardwareInfo: {
    readonly totalGb: number;
    readonly unifiedMemory: boolean;
    readonly chip?: string;
  } | null;
}

const localComputeCacheByEnvironment = new Map<EnvironmentId, CachedLocalComputeState>();

function persistPolicyToStorage(policy: TaskRoutingPolicy): void {
  try {
    window.localStorage.setItem(POLICY_STORAGE_KEY, JSON.stringify(policy));
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}

/**
 * Keeps the in-memory LocalComputeBar cache and persisted policy synchronized
 * when lane assignments are updated outside the bar (e.g. Settings -> Local models).
 */
export function updateCachedLocalComputePolicy(
  environmentId: EnvironmentId | null,
  policy: TaskRoutingPolicy,
): void {
  persistPolicyToStorage(policy);
  if (!environmentId) return;
  const existing = localComputeCacheByEnvironment.get(environmentId);
  if (existing) {
    localComputeCacheByEnvironment.set(environmentId, {
      ...existing,
      policy,
      liveSnapshot: existing.liveSnapshot
        ? {
            ...existing.liveSnapshot,
            policy,
          }
        : null,
    });
  } else {
    localComputeCacheByEnvironment.set(environmentId, {
      liveSnapshot: null,
      policy,
      activeModel: null,
      latestReceipt: null,
      tokensPerSecond: null,
      hardwareInfo: null,
    });
  }
}

/** Clears cached telemetry snapshots between unit tests. */
export function clearLocalComputeCacheForTests(): void {
  localComputeCacheByEnvironment.clear();
}

const LANE_PILL_LABEL: Record<TaskLane, string> = {
  quick: "Quick",
  code: "Code",
  deep: "Deep",
  vision: "Vision",
};

export interface LocalComputeBarController {
  readonly snapshot: LocalComputeTelemetrySnapshot;
  readonly activeEnvironmentId?: EnvironmentId;
  readonly clusterSummary?: ClusterSummarySnapshot | null;
  readonly busy?: boolean;
  readonly onRefresh: () => void | Promise<void>;
  readonly onPopoverOpen?: () => void | Promise<void>;
  readonly onSwitchModel: (serverId: InferenceServerId, modelId: string) => void | Promise<void>;
  readonly onUnloadModel: (serverId: InferenceServerId, modelId: string) => void | Promise<void>;
  readonly onRemoteSwitchModel?: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void | Promise<void>;
  readonly onRemoteUnloadModel?: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void | Promise<void>;
  readonly onUpdatePolicy: (patch: TaskRoutingPolicyPatch) => void | Promise<void>;
  readonly onPreviewRoute: (prompt: string) => void | Promise<void>;
  readonly onOpenBenchmark?: () => void;
}

/** Client-side JEV Stage-1 preview classifier used when server telemetry RPC is unavailable. */
export function previewJevRouteLocally(
  prompt: string,
  policy: TaskRoutingPolicy,
  availableModels: ReadonlyArray<AvailableLocalModel>,
  usedRamGb: number,
  tokensPerSecond: number | null,
  hasImageAttachments = false,
): RoutingReceipt {
  const started = performance.now();
  const text = prompt.trim();
  const lower = text.toLowerCase();

  const categories = lexicalStakes(text);
  const stakesTriggered = policy.stakesGuardEnabled && categories.length > 0;

  let lane: TaskLane = "quick";
  let tier: RoutingReceipt["tier"] = "fast";
  let confidence = 0.84;

  if (hasImageAttachments) {
    lane = "vision";
    tier = stakesTriggered ? "frontier" : "balanced";
    confidence = 1;
  } else if (stakesTriggered) {
    lane = "deep";
    tier = "frontier";
    confidence = 0.96;
  } else if (
    /\b(proofs?|formal|distributed consensus|multi[- ]agent|novel architecture|systems? architecture|soundness)\b/i.test(
      lower,
    )
  ) {
    lane = "deep";
    tier = "frontier";
    confidence = 0.91;
  } else if (
    /\b(refactor|debug|typescript|javascript|python|rust|diff|implement|code|function|component|schema|api design|fix|bug)\b/i.test(
      lower,
    )
  ) {
    lane = "code";
    tier = "balanced";
    confidence = 0.89;
  } else if (/^(hey|hi|hello|yo|thanks|thank you|ok|okay|gm)[\s!.?]*$/i.test(text)) {
    lane = "quick";
    tier = "nano";
    confidence = 0.94;
  }

  const configured = policy.laneModels[lane];
  const pickAuto = (): AvailableLocalModel | undefined => {
    if (configured !== undefined) {
      const exact = availableModels.find(
        (m) => m.serverId === configured.serverId && m.modelId === configured.modelId,
      );
      if (exact) return exact;
    }
    if (lane === "vision") {
      return (
        availableModels.find((m) => m.vision === true) ??
        availableModels.find((m) => /(vl|vision|gemma4|gemma3|llava)/i.test(m.modelId)) ??
        availableModels[0]
      );
    }
    if (lane === "code") {
      return (
        availableModels.find((m) => /(coder|codestral|devstral|code)/i.test(m.modelId)) ??
        availableModels[0]
      );
    }
    if (lane === "deep") {
      return (
        [...availableModels].toSorted((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))[0] ??
        availableModels[0]
      );
    }
    return (
      [...availableModels].toSorted(
        (a, b) =>
          (a.sizeBytes ?? Number.MAX_SAFE_INTEGER) - (b.sizeBytes ?? Number.MAX_SAFE_INTEGER),
      )[0] ?? availableModels[0]
    );
  };

  const chosen = pickAuto();
  const isLocal = chosen !== undefined;
  const selectedModel = chosen?.modelId ?? policy.frontierFallbackModel?.modelId ?? "unassigned";
  const selectedEndpoint =
    chosen?.baseUrl ??
    (policy.frontierFallbackModel
      ? `cloud://${policy.frontierFallbackModel.provider}`
      : "local://unconfigured");

  return {
    receiptId: `jev_ui_${Math.random().toString(16).slice(2, 10)}`,
    timestamp: new Date().toISOString(),
    requestedMode: policy.mode,
    decidedLane: lane,
    tier,
    selectedModel,
    selectedEndpoint,
    ...(chosen ? { selectedServerId: chosen.serverId } : {}),
    isLocal,
    reason: stakesTriggered
      ? `Stakes guard triggered (${categories.join(", ")}); escalated to deep lane.`
      : `Classified as ${tier} (${lane} lane, ${Math.round(confidence * 100)}% confidence) · ${
          configured ? `Configured ${lane} lane model` : `Auto-matched local model for ${lane} lane`
        }.`,
    confidence,
    stakesTriggered,
    stakesCategories: categories,
    scorerMode: policy.mode === "manual" ? "manual-override" : "heuristic",
    latencyMs: Number(Math.max(0.1, performance.now() - started).toFixed(2)),
    ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
    unifiedRamGb: usedRamGb,
  };
}

function mergePolicyPatch(
  current: TaskRoutingPolicy,
  patch: TaskRoutingPolicyPatch,
): TaskRoutingPolicy {
  const pick = (lane: TaskLane) => {
    const incoming = patch.laneModels?.[lane];
    if (incoming === null) return undefined;
    if (incoming !== undefined) return incoming;
    return current.laneModels[lane];
  };
  const quick = pick("quick");
  const code = pick("code");
  const deep = pick("deep");
  const vision = pick("vision");
  const laneModels: TaskRoutingLaneModels = {
    ...(quick !== undefined ? { quick } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(deep !== undefined ? { deep } : {}),
    ...(vision !== undefined ? { vision } : {}),
  };
  return {
    enabled: patch.enabled ?? current.enabled,
    mode: patch.mode ?? current.mode,
    useLocalLogprobScorer: patch.useLocalLogprobScorer ?? current.useLocalLogprobScorer,
    stakesGuardEnabled: patch.stakesGuardEnabled ?? current.stakesGuardEnabled,
    laneModels,
    ...(patch.frontierFallbackModel === null
      ? {}
      : patch.frontierFallbackModel !== undefined
        ? { frontierFallbackModel: patch.frontierFallbackModel }
        : current.frontierFallbackModel !== undefined
          ? { frontierFallbackModel: current.frontierFallbackModel }
          : {}),
    confidenceBumpThreshold: patch.confidenceBumpThreshold ?? current.confidenceBumpThreshold,
  };
}

function loadStoredPolicy(): TaskRoutingPolicy {
  try {
    const raw = window.localStorage.getItem(POLICY_STORAGE_KEY);
    if (!raw) return DEFAULT_TASK_ROUTING_POLICY;
    const parsed = JSON.parse(raw) as Partial<TaskRoutingPolicy>;
    return {
      ...DEFAULT_TASK_ROUTING_POLICY,
      ...parsed,
      laneModels: parsed.laneModels ?? {},
    };
  } catch {
    return DEFAULT_TASK_ROUTING_POLICY;
  }
}

export interface LocalComputeBarProps {
  readonly environmentId?: EnvironmentId | null;
  /** Optional injected controller for deterministic testing or custom transports. */
  readonly controller?: LocalComputeBarController;
  /** Optional injected live RPC client override for deterministic testing. */
  readonly rpcClient?: LocalComputeRpcClient;
  /** Optional shortcut handler to jump to Settings -> Local models benchmark auto-tuner. */
  readonly onOpenBenchmark?: () => void;
  readonly className?: string;
}

/** Pure presentational bar + popover used by both live and controlled modes. */
export const LocalComputeBarView = memo(function LocalComputeBarView({
  controller,
  className,
}: {
  readonly controller: LocalComputeBarController;
  readonly className?: string;
}) {
  const [open, setOpen] = useState(false);
  const { snapshot, busy = false } = controller;
  const { memory, activeModel, loadedModels, policy, latestReceipt, tokensPerSecond } = snapshot;

  const isAutoJev = policy.enabled && policy.mode === "auto-jev";
  const lanePillText = isAutoJev
    ? latestReceipt
      ? `Auto · ${LANE_PILL_LABEL[latestReceipt.decidedLane]}`
      : "Auto (JEV)"
    : activeModel?.lane
      ? LANE_PILL_LABEL[activeModel.lane]
      : "Manual";

  const activeLoaded =
    activeModel !== null
      ? loadedModels.find(
          (m) => m.serverId === activeModel.serverId && m.modelId === activeModel.modelId,
        )
      : loadedModels[0];

  const unloadTarget = activeLoaded ?? loadedModels[0] ?? null;

  const hasNvidiaVram =
    memory.platformKind === "nvidia-cuda" &&
    memory.vramTotalGb !== undefined &&
    memory.vramUsedGb !== undefined &&
    memory.vramTotalGb > 0;
  const gaugeUsedGb = hasNvidiaVram ? memory.vramUsedGb! : memory.usedGb;
  const gaugeTotalGb = hasNvidiaVram ? memory.vramTotalGb! : memory.totalGb;

  const ramPercent =
    gaugeTotalGb > 0 ? Math.min(100, Math.round((gaugeUsedGb / gaugeTotalGb) * 100)) : 0;
  const ramTone =
    memory.pressure === "critical" || ramPercent >= 90
      ? "bg-error"
      : memory.pressure === "warn" || ramPercent >= 75
        ? "bg-warning"
        : "bg-success";

  const compactEngine =
    memory.platformKind === "nvidia-cuda"
      ? (memory.acceleratorLabel ?? "NVIDIA CUDA")
      : memory.platformKind === "intel-mac"
        ? (memory.acceleratorLabel ?? "Intel Mac (CPU)")
        : snapshot.isLocal
          ? memory.unifiedMemory
            ? "Apple Silicon"
            : "Local"
          : "Cloud";

  const displayModel = activeModel?.modelId ?? (snapshot.isLocal ? "Select local model" : "Cloud");
  const showCompactEngine = compactEngine !== displayModel;
  const clusterSummary = controller.clusterSummary ?? null;
  const showClusterBadge = clusterSummary !== null && clusterSummary.onlineCount > 1;
  const clusterBadgeLabel = showClusterBadge
    ? `${clusterSummary.onlineCount} nodes · ${Math.round(clusterSummary.usedMemoryGb)}/${Math.round(clusterSummary.totalUsableMemoryGb)} GB pooled`
    : null;

  return (
    <div
      data-slot="local-compute-bar"
      className={cn("inline-flex items-center [-webkit-app-region:no-drag]", className)}
    >
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (nextOpen) {
            void controller.onPopoverOpen?.();
          }
        }}
      >
        <div
          className={cn(
            "inline-flex h-7 items-center gap-0 rounded-full border border-border bg-card/90 text-2xs leading-none text-card-foreground shadow-xs backdrop-blur-xs transition-colors hover:border-foreground/30",
          )}
        >
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label="Open local model switcher and compute telemetry"
                className="inline-flex h-full cursor-pointer items-center gap-1.5 rounded-l-full px-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            {/* Status dot + ENGINE */}
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                snapshot.isLocal ? "bg-success" : "bg-muted-foreground/50",
              )}
              aria-hidden
            />
            <CpuIcon className="size-3 shrink-0 opacity-75" aria-hidden />
            {showCompactEngine ? (
              <>
                <span className="hidden xl:inline font-semibold tracking-tight opacity-85">
                  {compactEngine}
                </span>

                <span className="hidden xl:inline opacity-35" aria-hidden>
                  ·
                </span>
              </>
            ) : null}

            {/* Active Model */}
            <span
              data-slot="local-compute-active-model"
              className="max-w-32 truncate font-mono font-medium"
            >
              {displayModel}
            </span>

            <span className="opacity-35" aria-hidden>
              ·
            </span>

            {/* Task Lane Pill */}
            <span
              data-slot="local-compute-lane-pill"
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-medium",
                latestReceipt?.stakesTriggered
                  ? "border-warning/45 bg-warning-surface text-warning-foreground"
                  : isAutoJev
                    ? "border-info/35 bg-info/12 text-info-foreground"
                    : "border-border bg-muted text-muted-foreground",
              )}
            >
              {latestReceipt?.stakesTriggered ? (
                <ShieldAlertIcon className="size-2.5 shrink-0" aria-hidden />
              ) : (
                <SparklesIcon className="size-2.5 shrink-0" aria-hidden />
              )}
              <span>{lanePillText}</span>
            </span>

            {/* Unified RAM / VRAM Gauge */}
            {gaugeTotalGb > 0 ? (
              <>
                <span className="hidden sm:inline opacity-35" aria-hidden>
                  ·
                </span>
                <span
                  data-slot="local-compute-ram-gauge"
                  className="hidden sm:inline-flex items-center gap-1.5 font-mono text-3xs opacity-85"
                >
                  {hasNvidiaVram ? (
                    <span>
                      {gaugeUsedGb.toFixed(1)} / {gaugeTotalGb.toFixed(1)} GB VRAM
                    </span>
                  ) : (
                    <>
                      <span className="hidden 2xl:inline uppercase opacity-65">RAM</span>
                      <span>
                        {Math.round(memory.usedGb)}/{Math.round(memory.totalGb)} GB
                      </span>
                    </>
                  )}
                  <span className="h-1.5 w-8 overflow-hidden rounded-full bg-foreground/12">
                    <span
                      className={cn("block h-full rounded-full", ramTone)}
                      style={{ width: `${ramPercent}%` }}
                    />
                  </span>
                </span>
              </>
            ) : null}

            {/* Live tok/s */}
            {tokensPerSecond !== null ? (
              <>
                <span className="hidden lg:inline opacity-35" aria-hidden>
                  ·
                </span>
                <span
                  data-slot="local-compute-tps"
                  className="hidden lg:inline font-mono text-3xs font-medium text-success-foreground"
                >
                  {Math.round(tokensPerSecond)} tok/s
                </span>
              </>
            ) : null}

            {/* Pooled cluster summary badge when >1 online environment is connected */}
            {clusterBadgeLabel !== null ? (
              <>
                <span className="hidden xl:inline opacity-35" aria-hidden>
                  ·
                </span>
                <span
                  data-slot="local-compute-cluster-badge"
                  className="hidden xl:inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/10 px-1.5 py-0.5 font-mono text-3xs font-medium text-info-foreground"
                >
                  <ServerIcon className="size-2.5 shrink-0" aria-hidden />
                  <span>{clusterBadgeLabel}</span>
                </span>
              </>
            ) : null}

            <ChevronDownIcon className="size-3 shrink-0 opacity-60" aria-hidden />
          </PopoverTrigger>

          {/* One-Click Unload Button when a local model is loaded */}
          {unloadTarget !== null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-slot="local-compute-unload-button"
                    aria-label={`Unload ${unloadTarget.modelId}`}
                    disabled={busy}
                    onClick={(event) => {
                      event.stopPropagation();
                      void controller.onUnloadModel(unloadTarget.serverId, unloadTarget.modelId);
                    }}
                    className="inline-flex h-full cursor-pointer items-center gap-1 rounded-r-full border-l border-border px-2 font-mono text-3xs font-medium text-error-foreground transition-colors hover:bg-error-surface disabled:opacity-50"
                  >
                    <PowerOffIcon className="size-2.5 shrink-0" aria-hidden />
                    <span>Unload</span>
                  </button>
                }
              />
              <TooltipPopup>
                {`Unload ${unloadTarget.modelId} from ${hasNvidiaVram ? "VRAM" : memory.unifiedMemory ? "Unified RAM" : "RAM"}`}
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>

        <PopoverPopup side="bottom" align="end" sideOffset={6} padding="compact">
          <TaskModelSwitcherPopover
            snapshot={snapshot}
            busy={busy}
            {...(clusterSummary ? { clusterNodes: clusterSummary.nodes } : {})}
            {...(controller.activeEnvironmentId !== undefined
              ? { activeEnvironmentId: controller.activeEnvironmentId }
              : {})}
            onRefresh={() => void controller.onRefresh()}
            onSwitchModel={(serverId, modelId) => void controller.onSwitchModel(serverId, modelId)}
            onUnloadModel={(serverId, modelId) => void controller.onUnloadModel(serverId, modelId)}
            {...(controller.onRemoteSwitchModel
              ? {
                  onRemoteSwitchModel: (envId, serverId, modelId) =>
                    void controller.onRemoteSwitchModel?.(envId, serverId, modelId),
                }
              : {})}
            {...(controller.onRemoteUnloadModel
              ? {
                  onRemoteUnloadModel: (envId, serverId, modelId) =>
                    void controller.onRemoteUnloadModel?.(envId, serverId, modelId),
                }
              : {})}
            onUpdatePolicy={(patch) => void controller.onUpdatePolicy(patch)}
            onPreviewRoute={(prompt) => void controller.onPreviewRoute(prompt)}
            {...(controller.onOpenBenchmark
              ? {
                  onOpenBenchmark: () => {
                    setOpen(false);
                    controller.onOpenBenchmark?.();
                  },
                }
              : {})}
          />
        </PopoverPopup>
      </Popover>
    </div>
  );
});

/** Live environment-connected LocalComputeBar wired into Workshop's top header. */
function ConnectedLocalComputeBar({
  environmentId,
  rpcClient,
  onOpenBenchmark,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly rpcClient?: LocalComputeRpcClient;
  readonly onOpenBenchmark?: () => void;
  readonly className?: string;
}) {
  const snapshots =
    useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId)) ?? NO_SNAPSHOTS;
  const refreshServers = useAtomCommand(serverEnvironment.refreshInferenceServers, {
    label: "refresh local inference servers",
    reportFailure: false,
  });
  const readHardware = useAtomCommand(serverEnvironment.getComputerHardware, {
    label: "read computer hardware",
    reportFailure: false,
  });
  const readUsage = useAtomCommand(serverEnvironment.getInferenceUsage, {
    label: "read local compute usage",
    reportFailure: false,
  });

  const rpcGetTelemetry = useAtomCommand(localComputeGetTelemetryCommand, {
    label: "read local compute telemetry",
    reportFailure: false,
  });
  const rpcSwitchModel = useAtomCommand(localComputeSwitchModelCommand, {
    label: "switch active local model",
    reportFailure: false,
  });
  const rpcUnloadModel = useAtomCommand(localComputeUnloadModelCommand, {
    label: "unload local model",
    reportFailure: false,
  });
  const rpcUpdatePolicy = useAtomCommand(localComputeUpdateRoutingPolicyCommand, {
    label: "update task routing policy",
    reportFailure: false,
  });
  const rpcRouteTask = useAtomCommand(localComputeRouteTaskCommand, {
    label: "route task via JEV",
    reportFailure: false,
  });

  const liveRpc = useMemo<LocalComputeRpcClient>(
    () =>
      rpcClient ?? {
        getTelemetry: async () => {
          const res = await rpcGetTelemetry({ environmentId, input: {} }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        switchModel: async (input) => {
          const res = await rpcSwitchModel({ environmentId, input }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        unloadModel: async (input) => {
          const res = await rpcUnloadModel({ environmentId, input }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        updateRoutingPolicy: async (patch) => {
          const res = await rpcUpdatePolicy({ environmentId, input: patch }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
        routeTask: async (input) => {
          const res = await rpcRouteTask({ environmentId, input }).catch(() => null);
          return res && res._tag === "Success" ? res.value : null;
        },
      },
    [
      environmentId,
      rpcClient,
      rpcGetTelemetry,
      rpcRouteTask,
      rpcSwitchModel,
      rpcUnloadModel,
      rpcUpdatePolicy,
    ],
  );

  const initialCached = localComputeCacheByEnvironment.get(environmentId);
  const [liveSnapshot, setLiveSnapshot] = useState<LocalComputeTelemetrySnapshot | null>(
    () => initialCached?.liveSnapshot ?? null,
  );
  const [policy, setPolicy] = useState<TaskRoutingPolicy>(
    () => initialCached?.policy ?? loadStoredPolicy(),
  );
  const [activeModel, setActiveModel] = useState<ActiveLocalModelSelection | null>(
    () => initialCached?.activeModel ?? null,
  );
  const [latestReceipt, setLatestReceipt] = useState<RoutingReceipt | null>(
    () => initialCached?.latestReceipt ?? null,
  );
  const [unloadedKeys, setUnloadedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [hardwareInfo, setHardwareInfo] = useState<{
    readonly totalGb: number;
    readonly unifiedMemory: boolean;
    readonly chip?: string;
  } | null>(() => initialCached?.hardwareInfo ?? null);
  const [tokensPerSecond, setTokensPerSecond] = useState<number | null>(
    () => initialCached?.tokensPerSecond ?? null,
  );
  const [busy, setBusy] = useState(false);

  // Hydrate cached telemetry when switching environments without flashing zero state.
  useEffect(() => {
    const cached = localComputeCacheByEnvironment.get(environmentId);
    if (!cached) return;
    if (cached.liveSnapshot !== null) {
      setLiveSnapshot(cached.liveSnapshot);
    }
    setPolicy(cached.policy);
    setActiveModel(cached.activeModel);
    setLatestReceipt(cached.latestReceipt);
    setHardwareInfo(cached.hardwareInfo);
    setTokensPerSecond(cached.tokensPerSecond);
  }, [environmentId]);

  // Keep per-environment cache synchronized so navigating Settings -> Back preserves real telemetry & lanes.
  useEffect(() => {
    if (liveSnapshot === null && hardwareInfo === null) {
      return;
    }
    localComputeCacheByEnvironment.set(environmentId, {
      liveSnapshot,
      policy,
      activeModel,
      latestReceipt,
      tokensPerSecond,
      hardwareInfo,
    });
  }, [
    activeModel,
    environmentId,
    hardwareInfo,
    latestReceipt,
    liveSnapshot,
    policy,
    tokensPerSecond,
  ]);

  const fetchHardwareAndUsage = useCallback(async () => {
    const [hwResult, usageResult] = await Promise.all([
      readHardware({ environmentId, input: {} }).catch(() => null),
      readUsage({ environmentId, input: { window: "24h" } }).catch(() => null),
    ]);
    if (hwResult && hwResult._tag === "Success") {
      setHardwareInfo({
        totalGb: Number((hwResult.value.totalMemoryBytes / GIB).toFixed(1)),
        unifiedMemory: hwResult.value.unifiedMemory,
        ...(hwResult.value.chip !== undefined ? { chip: hwResult.value.chip } : {}),
      });
    }
    if (usageResult && usageResult._tag === "Success") {
      const rowWithSpeed = usageResult.value.rows.find(
        (row) => row.decodeTokensPerSecond.p50 !== null,
      );
      if (rowWithSpeed?.decodeTokensPerSecond.p50 !== null && rowWithSpeed !== undefined) {
        setTokensPerSecond(Number(rowWithSpeed.decodeTokensPerSecond.p50.toFixed(1)));
      }
    }
  }, [environmentId, readHardware, readUsage]);

  const { environments } = useEnvironments();
  const connectedEnvironments = useMemo(
    () => environments.filter((env) => env.connection.phase === "connected"),
    [environments],
  );
  const rpcGetCapacitySnapshot = useAtomCommand(localComputeGetCapacitySnapshotCommand, {
    label: "read cluster node capacity snapshot",
    reportFailure: false,
  });
  const [clusterSummary, setClusterSummary] = useState<ClusterSummarySnapshot | null>(null);

  const fetchClusterSummary = useCallback(async () => {
    if (connectedEnvironments.length <= 1) {
      setClusterSummary(null);
      return;
    }
    const nodes = await Promise.all(
      connectedEnvironments.map(async (env): Promise<ClusterNodeTelemetry> => {
        const res = await rpcGetCapacitySnapshot({
          environmentId: env.environmentId,
          input: {},
        }).catch(() => null);
        if (res && res._tag === "Success") {
          const cap = res.value;
          return {
            environmentId: env.environmentId,
            label: env.label,
            status: "online",
            lastSeenAt: cap.telemetry.capturedAt,
            memory: cap.telemetry.memory,
            loadedModels: cap.activeModelResidency,
            availableModels: cap.telemetry.availableModels,
            activeModel: cap.telemetry.activeModel,
            tokensPerSecond: cap.telemetry.tokensPerSecond,
            activeQueueDepth: cap.activeQueueDepth,
            isLocalHost: env.environmentId === environmentId,
          };
        }
        return {
          environmentId: env.environmentId,
          label: env.label,
          status: "degraded",
          lastSeenAt: null,
          memory: { totalGb: 0, usedGb: 0, availableGb: 0, unifiedMemory: false },
          loadedModels: [],
          availableModels: [],
          activeModel: null,
          tokensPerSecond: null,
          activeQueueDepth: 0,
          isLocalHost: env.environmentId === environmentId,
        };
      }),
    );
    let onlineCount = 0;
    let offlineCount = 0;
    let totalUsableMemoryGb = 0;
    let usedMemoryGb = 0;
    let totalAvailableMemoryGb = 0;
    for (const node of nodes) {
      if (node.status === "offline") {
        offlineCount += 1;
        continue;
      }
      onlineCount += 1;
      const hasVram =
        node.memory.vramTotalGb !== undefined &&
        node.memory.vramUsedGb !== undefined &&
        node.memory.vramTotalGb > 0;
      const total = hasVram ? node.memory.vramTotalGb! : node.memory.totalGb;
      const used = hasVram ? node.memory.vramUsedGb! : node.memory.usedGb;
      const avail = hasVram ? Math.max(0, total - used) : node.memory.availableGb;
      totalUsableMemoryGb += total;
      usedMemoryGb += used;
      totalAvailableMemoryGb += avail;
    }
    setClusterSummary({
      capturedAt: new Date().toISOString(),
      onlineCount,
      offlineCount,
      totalUsableMemoryGb: Number(totalUsableMemoryGb.toFixed(1)),
      usedMemoryGb: Number(usedMemoryGb.toFixed(1)),
      totalAvailableMemoryGb: Number(totalAvailableMemoryGb.toFixed(1)),
      nodes,
    });
  }, [connectedEnvironments, environmentId, rpcGetCapacitySnapshot]);

  const fetchTelemetry = useCallback(async () => {
    const remote = await liveRpc.getTelemetry();
    void fetchClusterSummary();
    if (remote != null) {
      persistPolicyToStorage(remote.policy);
      const prevCache = localComputeCacheByEnvironment.get(environmentId);
      localComputeCacheByEnvironment.set(environmentId, {
        liveSnapshot: remote,
        policy: remote.policy,
        activeModel: remote.activeModel,
        latestReceipt: remote.latestReceipt,
        tokensPerSecond: remote.tokensPerSecond,
        hardwareInfo: prevCache?.hardwareInfo ?? null,
      });
      setLiveSnapshot(remote);
      setPolicy(remote.policy);
      setActiveModel(remote.activeModel);
      setLatestReceipt(remote.latestReceipt);
      setTokensPerSecond(remote.tokensPerSecond);
      setUnloadedKeys(new Set());
      return true;
    }
    await fetchHardwareAndUsage();
    return false;
  }, [environmentId, fetchClusterSummary, fetchHardwareAndUsage, liveRpc]);

  useEffect(() => {
    void fetchTelemetry();
  }, [fetchTelemetry]);

  const availableModels = useMemo<ReadonlyArray<AvailableLocalModel>>(
    () =>
      liveSnapshot !== null
        ? liveSnapshot.availableModels
        : snapshots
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
            ),
    [liveSnapshot, snapshots],
  );

  const effectiveActiveModel = useMemo<ActiveLocalModelSelection | null>(() => {
    if (activeModel !== null) return activeModel;
    if (liveSnapshot?.activeModel) return liveSnapshot.activeModel;
    const first = availableModels[0];
    if (!first) return null;
    return {
      serverId: first.serverId,
      modelId: first.modelId,
      endpoint: first.baseUrl,
      ...(first.engine !== undefined ? { engine: first.engine } : {}),
    };
  }, [activeModel, availableModels, liveSnapshot?.activeModel]);

  // Never fabricate a phantom loaded model before real telemetry arrives.
  const loadedModels = useMemo(() => {
    if (liveSnapshot === null) {
      return [];
    }
    return liveSnapshot.loadedModels.filter(
      (m) => !unloadedKeys.has(`${m.serverId}\u0000${m.modelId}`),
    );
  }, [liveSnapshot, unloadedKeys]);

  const totalGb = liveSnapshot?.memory.totalGb ?? hardwareInfo?.totalGb ?? 0;
  const loadedBytes = loadedModels.reduce(
    (sum, m) => sum + (m.sizeVramBytes ?? m.sizeBytes ?? 0),
    0,
  );
  const usedGb =
    liveSnapshot?.memory.usedGb ?? Number(Math.min(totalGb, loadedBytes / GIB).toFixed(1));
  const unifiedMemory = liveSnapshot?.memory.unifiedMemory ?? hardwareInfo?.unifiedMemory ?? false;
  const isLocal = liveSnapshot?.isLocal ?? availableModels.length > 0;
  const engineLabel =
    liveSnapshot?.engine ??
    (isLocal
      ? unifiedMemory
        ? `Apple Silicon · ${effectiveActiveModel?.engine ?? "Local"}`
        : `Local · ${effectiveActiveModel?.engine ?? "Inference"}`
      : unifiedMemory
        ? "Apple Silicon · Cloud"
        : "Cloud");

  const snapshot = useMemo<LocalComputeTelemetrySnapshot>(
    () => ({
      capturedAt: liveSnapshot?.capturedAt ?? new Date().toISOString(),
      engine: engineLabel,
      isLocal,
      memory: liveSnapshot?.memory ?? {
        totalGb,
        usedGb,
        availableGb: Number(Math.max(0, totalGb - usedGb).toFixed(1)),
        unifiedMemory,
        ...(hardwareInfo?.chip !== undefined ? { chip: hardwareInfo.chip } : {}),
        pressure:
          totalGb > 0 && usedGb / totalGb >= 0.9
            ? "critical"
            : totalGb > 0 && usedGb / totalGb >= 0.75
              ? "warn"
              : "normal",
      },
      loadedModels,
      availableModels,
      activeModel: effectiveActiveModel,
      tokensPerSecond,
      policy,
      latestReceipt,
    }),
    [
      availableModels,
      effectiveActiveModel,
      engineLabel,
      hardwareInfo?.chip,
      isLocal,
      latestReceipt,
      liveSnapshot?.capturedAt,
      liveSnapshot?.memory,
      loadedModels,
      policy,
      tokensPerSecond,
      totalGb,
      unifiedMemory,
      usedGb,
    ],
  );

  const handleRefresh = useCallback(async () => {
    setBusy(true);
    try {
      await Promise.all([
        refreshServers({ environmentId, input: {} }).catch(() => null),
        fetchTelemetry(),
      ]);
    } finally {
      setBusy(false);
    }
  }, [environmentId, fetchTelemetry, refreshServers]);

  const handleSwitchModel = useCallback(
    async (serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const remote = await liveRpc.switchModel({ serverId, modelId });
        if (remote !== null) {
          setActiveModel(remote.activeModel);
          setPolicy(remote.policy);
          setLatestReceipt(remote.receipt);
          setUnloadedKeys((prev) => {
            const next = new Set(prev);
            next.delete(`${serverId}\u0000${modelId}`);
            return next;
          });
          setLiveSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  activeModel: remote.activeModel,
                  policy: remote.policy,
                  latestReceipt: remote.receipt,
                }
              : prev,
          );
          toastManager.add({ type: "success", title: `Switched local model to ${modelId}` });
          void fetchTelemetry();
          return;
        }
      } finally {
        setBusy(false);
      }

      const target = availableModels.find((m) => m.serverId === serverId && m.modelId === modelId);
      const endpoint = target?.baseUrl ?? `server://${serverId}`;
      setActiveModel({
        serverId,
        modelId,
        endpoint,
        ...(target?.engine !== undefined ? { engine: target.engine } : {}),
      });
      setUnloadedKeys((prev) => {
        const next = new Set(prev);
        next.delete(`${serverId}\u0000${modelId}`);
        return next;
      });
      setLatestReceipt({
        receiptId: `jev_sw_${Math.random().toString(16).slice(2, 10)}`,
        timestamp: new Date().toISOString(),
        requestedMode: policy.mode,
        decidedLane: "code",
        tier: "balanced",
        selectedModel: modelId,
        selectedEndpoint: endpoint,
        selectedServerId: serverId,
        isLocal: true,
        reason: `Switched active local model to ${modelId}.`,
        confidence: 1,
        stakesTriggered: false,
        stakesCategories: [],
        scorerMode: "manual-override",
        latencyMs: 0,
        ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
        unifiedRamGb: usedGb,
      });
      toastManager.add({ type: "success", title: `Switched local model to ${modelId}` });
    },
    [availableModels, fetchTelemetry, liveRpc, policy.mode, tokensPerSecond, usedGb],
  );

  const handleUnloadModel = useCallback(
    async (serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const remote = await liveRpc.unloadModel({ serverId, modelId });
        if (remote !== null) {
          if (remote.unloaded) {
            setUnloadedKeys((prev) => new Set(prev).add(`${serverId}\u0000${modelId}`));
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
          }
          toastManager.add({
            type: remote.unloaded ? "info" : "warning",
            title: remote.unloaded ? `Unloaded ${modelId}` : `Unload ${modelId}`,
            description: remote.message,
          });
          void fetchTelemetry();
          return;
        }
      } finally {
        setBusy(false);
      }

      setUnloadedKeys((prev) => new Set(prev).add(`${serverId}\u0000${modelId}`));
      toastManager.add({
        type: "info",
        title: `Unloaded ${modelId}`,
        description: "Requested Ollama keep_alive=0 to free Unified RAM.",
      });
    },
    [fetchTelemetry, liveRpc],
  );

  const handleUpdatePolicy = useCallback(
    async (patch: TaskRoutingPolicyPatch) => {
      setPolicy((prev) => {
        const next = mergePolicyPatch(prev, patch);
        persistPolicyToStorage(next);
        return next;
      });

      const remote = await liveRpc.updateRoutingPolicy(patch);
      if (remote !== null) {
        setPolicy(remote.policy);
        setLiveSnapshot((prev) => (prev ? { ...prev, policy: remote.policy } : prev));
        updateCachedLocalComputePolicy(environmentId, remote.policy);
      }
    },
    [environmentId, liveRpc],
  );

  const handlePreviewRoute = useCallback(
    async (prompt: string) => {
      setBusy(true);
      try {
        const remote = await liveRpc.routeTask({ prompt });
        if (remote !== null) {
          const receipt = remote.receipt;
          setLatestReceipt(receipt);
          if (receipt.selectedServerId !== undefined && receipt.isLocal) {
            setActiveModel({
              serverId: receipt.selectedServerId,
              modelId: receipt.selectedModel,
              endpoint: receipt.selectedEndpoint,
              lane: receipt.decidedLane,
            });
          }
          setLiveSnapshot((prev) => (prev ? { ...prev, latestReceipt: receipt } : prev));
          return;
        }
      } finally {
        setBusy(false);
      }

      const receipt = previewJevRouteLocally(
        prompt,
        policy,
        availableModels,
        usedGb,
        tokensPerSecond,
      );
      setLatestReceipt(receipt);
      if (receipt.selectedServerId !== undefined && receipt.isLocal) {
        setActiveModel({
          serverId: receipt.selectedServerId,
          modelId: receipt.selectedModel,
          endpoint: receipt.selectedEndpoint,
          lane: receipt.decidedLane,
        });
      }
    },
    [availableModels, liveRpc, policy, tokensPerSecond, usedGb],
  );

  const handleRemoteSwitchModel = useCallback(
    async (targetEnvId: EnvironmentId, serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const res = await rpcSwitchModel({
          environmentId: targetEnvId,
          input: { serverId, modelId },
        }).catch(() => null);
        if (res && res._tag === "Success") {
          toastManager.add({ type: "success", title: `Loaded ${modelId} on remote node` });
          void fetchClusterSummary();
        }
      } finally {
        setBusy(false);
      }
    },
    [fetchClusterSummary, rpcSwitchModel],
  );

  const handleRemoteUnloadModel = useCallback(
    async (targetEnvId: EnvironmentId, serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const res = await rpcUnloadModel({
          environmentId: targetEnvId,
          input: { serverId, modelId },
        }).catch(() => null);
        if (res && res._tag === "Success") {
          toastManager.add({
            type: res.value.unloaded ? "info" : "warning",
            title: res.value.unloaded ? `Unloaded ${modelId}` : `Unload ${modelId}`,
            description: res.value.message,
          });
          void fetchClusterSummary();
        }
      } finally {
        setBusy(false);
      }
    },
    [fetchClusterSummary, rpcUnloadModel],
  );

  const handlePopoverOpen = useCallback(() => {
    void fetchTelemetry();
  }, [fetchTelemetry]);

  const controller = useMemo<LocalComputeBarController>(
    () => ({
      snapshot,
      activeEnvironmentId: environmentId,
      clusterSummary,
      busy,
      onRefresh: handleRefresh,
      onPopoverOpen: handlePopoverOpen,
      onSwitchModel: handleSwitchModel,
      onUnloadModel: handleUnloadModel,
      onRemoteSwitchModel: handleRemoteSwitchModel,
      onRemoteUnloadModel: handleRemoteUnloadModel,
      onUpdatePolicy: handleUpdatePolicy,
      onPreviewRoute: handlePreviewRoute,
      ...(onOpenBenchmark ? { onOpenBenchmark } : {}),
    }),
    [
      busy,
      clusterSummary,
      environmentId,
      handlePopoverOpen,
      handlePreviewRoute,
      handleRefresh,
      handleRemoteSwitchModel,
      handleRemoteUnloadModel,
      handleSwitchModel,
      handleUnloadModel,
      handleUpdatePolicy,
      onOpenBenchmark,
      snapshot,
    ],
  );

  return <LocalComputeBarView controller={controller} {...(className ? { className } : {})} />;
}

export const LocalComputeBar = memo(function LocalComputeBar({
  environmentId,
  controller,
  rpcClient,
  onOpenBenchmark,
  className,
}: LocalComputeBarProps) {
  if (controller !== undefined) {
    return <LocalComputeBarView controller={controller} {...(className ? { className } : {})} />;
  }
  if (!environmentId) return null;
  return (
    <ConnectedLocalComputeBar
      environmentId={environmentId}
      {...(rpcClient ? { rpcClient } : {})}
      {...(onOpenBenchmark ? { onOpenBenchmark } : {})}
      {...(className ? { className } : {})}
    />
  );
});
