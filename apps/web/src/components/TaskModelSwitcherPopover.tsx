import {
  TASK_LANES,
  type ClusterNodeTelemetry,
  type EnvironmentId,
  type InferenceServerId,
  type LocalComputeTelemetrySnapshot,
  type TaskLane,
  type TaskRoutingPolicyPatch,
} from "@alstead/contracts";
import {
  BrainIcon,
  CheckIcon,
  Code2Icon,
  CpuIcon,
  EyeIcon,
  FlameIcon,
  GaugeIcon,
  PowerOffIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  SparklesIcon,
  ZapIcon,
} from "lucide-react";
import { memo, useState, type FormEvent } from "react";

import { cn } from "~/lib/utils";
import { RoutingReceiptPill } from "./RoutingReceiptPill";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const GIB = 1024 ** 3;

const LANE_CONFIG: ReadonlyArray<{
  readonly lane: TaskLane;
  readonly label: string;
  readonly hint: string;
  readonly Icon: typeof ZapIcon;
}> = [
  { lane: "quick", label: "Quick", hint: "Greetings, Q&A, summaries", Icon: ZapIcon },
  { lane: "code", label: "Code", hint: "Coding, debug, diffs, refactors", Icon: Code2Icon },
  { lane: "deep", label: "Deep", hint: "Architecture, proofs, high-stakes", Icon: BrainIcon },
  { lane: "vision", label: "Vision", hint: "Auto when images attached", Icon: EyeIcon },
];

function formatSizeGb(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / GIB;
  return gb >= 10 ? `${gb.toFixed(0)} GB` : `${gb.toFixed(1)} GB`;
}

export interface TaskModelSwitcherPopoverProps {
  readonly snapshot: LocalComputeTelemetrySnapshot;
  readonly busy?: boolean;
  readonly clusterNodes?: ReadonlyArray<ClusterNodeTelemetry>;
  readonly activeEnvironmentId?: EnvironmentId;
  readonly onRefresh: () => void;
  readonly onSwitchModel: (serverId: InferenceServerId, modelId: string) => void;
  readonly onUnloadModel: (serverId: InferenceServerId, modelId: string) => void;
  readonly onRemoteSwitchModel?: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void;
  readonly onRemoteUnloadModel?: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void;
  readonly onUpdatePolicy: (patch: TaskRoutingPolicyPatch) => void;
  readonly onPreviewRoute: (prompt: string) => void;
  readonly onOpenBenchmark?: () => void;
}

export const TaskModelSwitcherPopover = memo(function TaskModelSwitcherPopover({
  snapshot,
  busy = false,
  clusterNodes,
  activeEnvironmentId,
  onRefresh,
  onSwitchModel,
  onUnloadModel,
  onRemoteSwitchModel,
  onRemoteUnloadModel,
  onUpdatePolicy,
  onPreviewRoute,
  onOpenBenchmark,
}: TaskModelSwitcherPopoverProps) {
  const [previewPrompt, setPreviewPrompt] = useState("");
  const [selectedClusterEnvId, setSelectedClusterEnvId] = useState<EnvironmentId | null>(null);
  const { memory, loadedModels, availableModels, activeModel, policy, latestReceipt } = snapshot;

  const onlineClusterNodes = (clusterNodes ?? []).filter((node) => node.status !== "offline");
  const hasClusterSwitcher = onlineClusterNodes.length > 1;
  const inspectedNode = hasClusterSwitcher
    ? (onlineClusterNodes.find((n) => n.environmentId === selectedClusterEnvId) ??
      onlineClusterNodes.find((n) => n.environmentId === activeEnvironmentId) ??
      onlineClusterNodes[0] ??
      null)
    : null;
  const isInspectingRemoteNode =
    inspectedNode !== null &&
    (activeEnvironmentId !== undefined
      ? inspectedNode.environmentId !== activeEnvironmentId
      : !inspectedNode.isLocalHost);

  const hasNvidiaVram =
    memory.platformKind === "nvidia-cuda" &&
    memory.vramTotalGb !== undefined &&
    memory.vramUsedGb !== undefined &&
    memory.vramTotalGb > 0;
  const gaugeUsedGb = hasNvidiaVram ? memory.vramUsedGb! : memory.usedGb;
  const gaugeTotalGb = hasNvidiaVram ? memory.vramTotalGb! : memory.totalGb;
  const ramPercent =
    gaugeTotalGb > 0 ? Math.min(100, Math.round((gaugeUsedGb / gaugeTotalGb) * 100)) : 0;
  const ramBarColor =
    memory.pressure === "critical" || ramPercent >= 90
      ? "bg-error"
      : memory.pressure === "warn" || ramPercent >= 75
        ? "bg-warning"
        : "bg-success";
  const gaugeLabel = hasNvidiaVram
    ? `VRAM${memory.gpuUtilizationPercent !== undefined ? ` · ${memory.gpuUtilizationPercent}% GPU` : ""}`
    : memory.unifiedMemory
      ? "UNIFIED RAM"
      : "SYSTEM RAM";

  const loadedKeySet = new Set(loadedModels.map((m) => `${m.serverId}\u0000${m.modelId}`));
  const isAutoJev = policy.enabled && policy.mode === "auto-jev";

  const handlePreviewSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = previewPrompt.trim();
    if (!trimmed) return;
    onPreviewRoute(trimmed);
  };

  return (
    <div
      data-slot="task-model-switcher-popover"
      className="flex w-90 max-w-full flex-col gap-3 text-xs text-popover-foreground"
    >
      {/* Header: Engine + Unified RAM + tok/s */}
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/50 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <CpuIcon className="size-3.5 shrink-0 text-info-foreground" aria-hidden />
            <span className="truncate font-semibold tracking-tight">{snapshot.engine}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {snapshot.tokensPerSecond !== null ? (
              <span className="inline-flex items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs font-medium text-success-foreground">
                <FlameIcon className="size-2.5" aria-hidden />
                {snapshot.tokensPerSecond.toFixed(1)} tok/s
              </span>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Refresh local compute telemetry"
              disabled={busy}
              onClick={onRefresh}
            >
              <RefreshCwIcon className={cn("size-3", busy && "animate-spin")} aria-hidden />
            </Button>
          </div>
        </div>

        {/* Unified RAM / VRAM Gauge */}
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between font-mono text-3xs text-muted-foreground">
            <span>{gaugeLabel}</span>
            <span>
              {hasNvidiaVram
                ? `${gaugeUsedGb.toFixed(1)} / ${gaugeTotalGb.toFixed(1)} GB VRAM (${ramPercent}%)`
                : `${memory.usedGb.toFixed(1)} / ${memory.totalGb.toFixed(0)} GB (${ramPercent}%)`}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
            <div
              className={cn("h-full rounded-full transition-[width] duration-300", ramBarColor)}
              style={{ width: `${ramPercent}%` }}
            />
          </div>
          {hasNvidiaVram && memory.totalGb > 0 ? (
            <div className="flex items-center justify-between font-mono text-3xs text-muted-foreground/80">
              <span>SYSTEM RAM</span>
              <span>
                {memory.usedGb.toFixed(1)} / {memory.totalGb.toFixed(0)} GB
              </span>
            </div>
          ) : null}
        </div>

        {memory.advisory ? (
          <div
            data-slot="local-compute-platform-advisory"
            className="rounded-md border border-warning/35 bg-warning-surface px-2 py-1 text-3xs leading-snug text-warning-foreground"
          >
            {memory.advisory}
          </div>
        ) : null}
      </div>

      {/* Cluster Nodes Switcher (when >1 online node is paired) */}
      {hasClusterSwitcher && inspectedNode !== null ? (
        <div
          data-slot="cluster-nodes-switcher"
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/40 p-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              <ServerIcon className="size-3" aria-hidden />
              Cluster Nodes
            </span>
            <span className="font-mono text-3xs text-muted-foreground">
              {onlineClusterNodes.length} online
            </span>
          </div>
          <div className="flex flex-wrap gap-1">
            {onlineClusterNodes.map((node) => {
              const isSelected = node.environmentId === inspectedNode.environmentId;
              return (
                <button
                  key={node.environmentId}
                  type="button"
                  data-slot="cluster-node-tab"
                  aria-pressed={isSelected}
                  onClick={() => setSelectedClusterEnvId(node.environmentId)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-3xs font-medium transition-colors",
                    isSelected
                      ? "border-info/50 bg-info/12 text-info-foreground"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="size-1.5 rounded-full bg-success" aria-hidden />
                  <span className="truncate max-w-28">{node.label}</span>
                  <span className="font-mono opacity-75">
                    {Math.round(node.memory.availableGb)}G free
                  </span>
                </button>
              );
            })}
          </div>
          {isInspectingRemoteNode ? (
            <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
              <div className="flex items-center justify-between font-mono text-3xs text-muted-foreground">
                <span>{inspectedNode.label} models</span>
                <span>{inspectedNode.loadedModels.length} loaded</span>
              </div>
              {inspectedNode.availableModels.length === 0 ? (
                <div className="text-3xs text-muted-foreground">
                  No local models ready on {inspectedNode.label}.
                </div>
              ) : (
                <div className="flex max-h-32 flex-col gap-1 overflow-y-auto">
                  {inspectedNode.availableModels.map((item) => {
                    const remoteKey = `${inspectedNode.environmentId}\u0000${item.serverId}\u0000${item.modelId}`;
                    const isRemoteLoaded = inspectedNode.loadedModels.some(
                      (m) => m.serverId === item.serverId && m.modelId === item.modelId,
                    );
                    return (
                      <div
                        key={remoteKey}
                        className="flex items-center justify-between gap-2 rounded border border-border/70 bg-card px-2 py-1"
                      >
                        <span className="truncate font-mono text-2xs">{item.modelId}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Load ${item.modelId} on ${inspectedNode.label}`}
                            disabled={busy || !onRemoteSwitchModel}
                            onClick={() =>
                              onRemoteSwitchModel?.(
                                inspectedNode.environmentId,
                                item.serverId,
                                item.modelId,
                              )
                            }
                            className="cursor-pointer rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-3xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
                          >
                            Load
                          </button>
                          {isRemoteLoaded ? (
                            <button
                              type="button"
                              aria-label={`Unload ${item.modelId} on ${inspectedNode.label}`}
                              disabled={busy || !onRemoteUnloadModel}
                              onClick={() =>
                                onRemoteUnloadModel?.(
                                  inspectedNode.environmentId,
                                  item.serverId,
                                  item.modelId,
                                )
                              }
                              className="cursor-pointer rounded border border-error/30 bg-error-surface px-1.5 py-0.5 font-mono text-3xs font-medium text-error-foreground hover:bg-error/20 disabled:opacity-50"
                            >
                              Unload
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Instant 1-Click Local Model Switcher */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            Installed Local Models
          </span>
          <span className="font-mono text-3xs text-muted-foreground">
            {loadedModels.length} loaded · {availableModels.length} ready
          </span>
        </div>

        {availableModels.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-3 py-2.5 text-2xs text-muted-foreground">
            No ready local model servers connected. Start Ollama or LM Studio on loopback to switch
            local models here.
          </div>
        ) : (
          <div className="flex max-h-40 flex-col gap-1 overflow-y-auto pr-0.5">
            {availableModels.map((item) => {
              const key = `${item.serverId}\u0000${item.modelId}`;
              const isLoaded = loadedKeySet.has(key);
              const isActive =
                activeModel?.serverId === item.serverId && activeModel?.modelId === item.modelId;
              const sizeLabel = formatSizeGb(item.sizeBytes);
              return (
                <div
                  key={key}
                  className={cn(
                    "group flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 transition-colors",
                    isActive
                      ? "border-info/50 bg-info/10"
                      : "border-transparent bg-muted/60 hover:border-border",
                  )}
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                    onClick={() => onSwitchModel(item.serverId, item.modelId)}
                    disabled={busy}
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        isLoaded ? "bg-success" : "bg-muted-foreground/40",
                      )}
                      aria-hidden
                    />
                    <span className="sr-only">
                      {isLoaded ? "Loaded in memory" : "Installed on disk"}
                    </span>
                    <span className="truncate font-mono text-2xs font-medium">{item.modelId}</span>
                    {item.quantization ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
                        {item.quantization}
                      </span>
                    ) : null}
                    {item.vision ? (
                      <span className="shrink-0 rounded bg-warning-surface px-1 py-0.5 font-mono text-3xs text-warning-foreground">
                        Vision
                      </span>
                    ) : null}
                    {sizeLabel ? (
                      <span className="ml-auto shrink-0 font-mono text-3xs text-muted-foreground">
                        {sizeLabel}
                      </span>
                    ) : null}
                    {isActive ? (
                      <CheckIcon className="size-3.5 shrink-0 text-info-foreground" />
                    ) : null}
                  </button>

                  {isLoaded ? (
                    <button
                      type="button"
                      aria-label={`Unload ${item.modelId}`}
                      disabled={busy}
                      onClick={(event) => {
                        event.stopPropagation();
                        onUnloadModel(item.serverId, item.modelId);
                      }}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-error/30 bg-error-surface px-1.5 py-0.5 font-mono text-3xs font-medium text-error-foreground transition-colors hover:bg-error/20 disabled:opacity-50"
                    >
                      <PowerOffIcon className="size-2.5" aria-hidden />
                      Unload
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* JEV Task-Aware Auto-Routing Controls */}
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/50 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <SparklesIcon className="size-3.5 shrink-0 text-info-foreground" aria-hidden />
            <div className="min-w-0">
              <div className="font-semibold leading-tight">Auto-Switch by Task (JEV)</div>
              <div className="text-3xs text-muted-foreground">
                Pick the fastest sufficient local model per turn
              </div>
            </div>
          </div>
          <Switch
            aria-label="Auto-Switch by Task (JEV)"
            checked={isAutoJev}
            disabled={busy}
            onCheckedChange={(checked) =>
              onUpdatePolicy({
                enabled: checked,
                mode: checked ? "auto-jev" : "manual",
              })
            }
          />
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <ShieldCheckIcon className="size-3.5 shrink-0 text-warning-foreground" aria-hidden />
            <div className="min-w-0">
              <div className="font-medium leading-tight">Stakes Guard (High-Stakes Tripwire)</div>
              <div className="text-3xs text-muted-foreground">
                Medical, safety, legal, financial, security, irreversible
              </div>
            </div>
          </div>
          <Switch
            aria-label="Stakes Guard (High-Stakes Tripwire)"
            checked={policy.stakesGuardEnabled}
            disabled={busy}
            onCheckedChange={(checked) => onUpdatePolicy({ stakesGuardEnabled: checked })}
          />
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2">
          <div className="min-w-0">
            <div className="font-medium leading-tight">Local Logprob Scorer</div>
            <div className="text-3xs text-muted-foreground">
              Loopback-only 1-token JEV System-1 classifier
            </div>
          </div>
          <Switch
            aria-label="Local Logprob Scorer"
            checked={policy.useLocalLogprobScorer}
            disabled={busy}
            onCheckedChange={(checked) => onUpdatePolicy({ useLocalLogprobScorer: checked })}
          />
        </div>

        {/* Lane Model Assignments */}
        <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
              Task Lane Models
            </span>
            {onOpenBenchmark ? (
              <button
                type="button"
                data-slot="task-switcher-auto-tune-button"
                disabled={busy}
                onClick={onOpenBenchmark}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-3xs font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-50"
              >
                <GaugeIcon className="size-3 shrink-0" aria-hidden />
                <span>Auto-Tune ($0)</span>
              </button>
            ) : null}
          </div>
          {LANE_CONFIG.map(({ lane, label, hint, Icon }) => {
            const assigned = policy.laneModels[lane];
            const currentValue = assigned ? `${assigned.serverId}\u0000${assigned.modelId}` : "";
            return (
              <label key={lane} className="flex items-center justify-between gap-2 text-2xs">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="font-medium">{label}</span>
                      </span>
                    }
                  />
                  <TooltipPopup>{hint}</TooltipPopup>
                </Tooltip>
                <select
                  aria-label={`${label} lane model`}
                  value={currentValue}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (!value) {
                      onUpdatePolicy({ laneModels: { [lane]: null } });
                      return;
                    }
                    const [serverId, modelId] = value.split("\u0000");
                    if (serverId && modelId) {
                      onUpdatePolicy({
                        laneModels: {
                          [lane]: {
                            serverId: serverId as InferenceServerId,
                            modelId,
                          },
                        },
                      });
                    }
                  }}
                  className="max-w-48 truncate rounded border border-input bg-card px-1.5 py-0.5 font-mono text-3xs text-foreground outline-none focus:border-ring"
                >
                  <option value="">Auto-match (JEV)</option>
                  {availableModels.map((m) => {
                    const val = `${m.serverId}\u0000${m.modelId}`;
                    return (
                      <option key={val} value={val}>
                        {m.modelId}
                      </option>
                    );
                  })}
                </select>
              </label>
            );
          })}
        </div>
      </div>

      {/* Live JEV Routing Receipt + Quick Dry-Run Tester */}
      <div className="flex flex-col gap-1.5">
        <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          Last JEV Routing Receipt
        </span>
        <RoutingReceiptPill receipt={latestReceipt} variant="expanded" />
        <form onSubmit={handlePreviewSubmit} className="flex items-center gap-1.5 pt-0.5">
          <input
            type="text"
            value={previewPrompt}
            onChange={(event) => setPreviewPrompt(event.target.value)}
            placeholder="Test JEV route (e.g. 'refactor diff' or 'drop table')"
            aria-label="Test JEV task routing prompt"
            className="min-w-0 flex-1 rounded-md border border-input bg-card px-2 py-1 text-2xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:border-ring"
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={busy || !previewPrompt.trim()}
          >
            Route
          </Button>
        </form>
      </div>
    </div>
  );
});

export { TASK_LANES };
