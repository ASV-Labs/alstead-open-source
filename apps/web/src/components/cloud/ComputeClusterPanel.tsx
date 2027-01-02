import {
  isPrivateNetworkAddress,
  type ClusterNodeTelemetry,
  type ClusterSummarySnapshot,
  type EnvironmentId,
  type InferenceServerId,
  type LanModelSyncPullState,
} from "@alstead/contracts";
import { connectionRoutes, routeHttpBaseUrl } from "@alstead/client-runtime/connection";
import { createRuntimeCommand } from "@alstead/client-runtime/state/runtime";
import { isLocalLoopbackHost } from "@alstead/shared/hostClassification";
import {
  collectClusterSummary,
  dispatchRemoteSwitchModel,
  dispatchRemoteUnloadModel,
  initiateLanModelSync,
  type ClusterNodeDescriptor,
  type LanModelSyncDispatchInput,
} from "@alstead/client-runtime/cluster/coordinator";
import {
  createClusterTelemetryAtoms,
  routePromptCapacity,
} from "@alstead/client-runtime/state/cluster-telemetry";
import * as Effect from "effect/Effect";
import {
  ActivityIcon,
  ArrowDownToLineIcon,
  CpuIcon,
  FlameIcon,
  HardDriveIcon,
  PowerOffIcon,
  RefreshCwIcon,
  ServerIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { readPreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const GIB = 1024 ** 3;

const clusterTelemetryAtoms = createClusterTelemetryAtoms(connectionAtomRuntime);

const collectClusterSummaryCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "cluster-panel:collect-summary",
  execute: (descriptors: ReadonlyArray<ClusterNodeDescriptor>) =>
    collectClusterSummary(descriptors),
});

const remoteSwitchModelCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "cluster-panel:dispatch-switch-model",
  execute: (input: {
    readonly environmentId: EnvironmentId;
    readonly serverId: InferenceServerId;
    readonly modelId: string;
  }) =>
    dispatchRemoteSwitchModel(input.environmentId, {
      serverId: input.serverId,
      modelId: input.modelId,
    }),
});

const remoteUnloadModelCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "cluster-panel:dispatch-unload-model",
  execute: (input: {
    readonly environmentId: EnvironmentId;
    readonly serverId: InferenceServerId;
    readonly modelId: string;
  }) =>
    dispatchRemoteUnloadModel(input.environmentId, {
      serverId: input.serverId,
      modelId: input.modelId,
    }),
});

const lanModelSyncCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "cluster-panel:initiate-lan-sync",
  execute: (input: LanModelSyncDispatchInput) =>
    Effect.asVoid(initiateLanModelSync(input)).pipe(Effect.as(true)),
});

export interface ClusterLanSyncOffer {
  readonly tag: string;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceLabel: string;
  readonly sizeBytes?: number;
}

export interface LanSyncManualPrompt {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly sourceLabel: string;
  readonly tag: string;
  readonly reason: string;
}

export type LanSyncSourceBaseUrlResolution =
  | { readonly ok: true; readonly sourceBaseUrl: string }
  | { readonly ok: false; readonly reason: string };

function isUsableLanSyncCandidateUrl(
  rawUrl: string,
  allowLoopback: boolean,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    return { ok: false, reason: "Peer URL must not be empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `"${trimmed}" is not a valid URL.` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported protocol "${parsed.protocol}" for LAN sync.` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "LAN sync URL must not contain embedded credentials." };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, reason: "LAN sync URL must not contain a query string or hash." };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname.startsWith("169.254.") || hostname.startsWith("::ffff:169.254.")) {
    return { ok: false, reason: "Refused link-local metadata address for LAN sync." };
  }
  if (!isPrivateNetworkAddress(trimmed)) {
    return {
      ok: false,
      reason: `Address "${parsed.hostname}" is not a private LAN or Tailscale network address.`,
    };
  }
  if (!allowLoopback && isLocalLoopbackHost(parsed.hostname)) {
    return {
      ok: false,
      reason: `Loopback address "${parsed.hostname}" cannot be reached from a remote node.`,
    };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${normalizedPath}` };
}

/**
 * Resolves a reachable non-loopback LAN or Tailscale base URL for `sourceEnvironmentId` when
 * syncing to a different `targetEnvironmentId`. Never silently forwards `127.0.0.1` / `localhost`
 * / `::1` to a remote computer.
 */
export function resolveLanSyncSourceBaseUrl(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly sourceLabel?: string;
  readonly explicitOverrideUrl?: string | null;
  readonly preparedHttpBaseUrl?: string | null;
  readonly routeHttpBaseUrls?: ReadonlyArray<string>;
  readonly directEndpointHttpBaseUrls?: ReadonlyArray<string>;
}): LanSyncSourceBaseUrlResolution {
  const allowLoopback = input.sourceEnvironmentId === input.targetEnvironmentId;
  const label = input.sourceLabel?.trim() || "the source computer";

  if (input.explicitOverrideUrl !== undefined && input.explicitOverrideUrl !== null) {
    const trimmedOverride = input.explicitOverrideUrl.trim();
    if (trimmedOverride !== "") {
      const checked = isUsableLanSyncCandidateUrl(trimmedOverride, allowLoopback);
      if (!checked.ok) {
        return { ok: false, reason: checked.reason };
      }
      return { ok: true, sourceBaseUrl: checked.url };
    }
  }

  const candidates: Array<string> = [
    ...(input.directEndpointHttpBaseUrls ?? []),
    ...(input.routeHttpBaseUrls ?? []),
    ...(input.preparedHttpBaseUrl ? [input.preparedHttpBaseUrl] : []),
  ];

  for (const candidate of candidates) {
    const checked = isUsableLanSyncCandidateUrl(candidate, allowLoopback);
    if (checked.ok) {
      return { ok: true, sourceBaseUrl: checked.url };
    }
  }

  return {
    ok: false,
    reason: `No reachable LAN or Tailscale address found for ${label}. Enter a non-loopback LAN/Tailscale URL (e.g. http://192.168.1.10:3773 or https://node.tailnet.ts.net) instead of loopback.`,
  };
}

export interface ComputeClusterPanelViewProps {
  readonly summary: ClusterSummarySnapshot;
  readonly busy?: boolean;
  readonly pullsByNode?: ReadonlyMap<EnvironmentId, ReadonlyArray<LanModelSyncPullState>>;
  readonly manualSyncPrompt?: LanSyncManualPrompt | null;
  readonly onRefresh: () => void;
  readonly onSwitchModel: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void;
  readonly onUnloadModel: (
    environmentId: EnvironmentId,
    serverId: InferenceServerId,
    modelId: string,
  ) => void;
  readonly onSyncOverLan: (
    sourceEnvironmentId: EnvironmentId,
    targetEnvironmentId: EnvironmentId,
    tag: string,
  ) => void;
  readonly onSubmitManualSyncUrl?: (
    sourceEnvironmentId: EnvironmentId,
    targetEnvironmentId: EnvironmentId,
    tag: string,
    sourceBaseUrl: string,
  ) => void;
  readonly onDismissManualSyncPrompt?: () => void;
}

function formatSizeGb(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / GIB;
  return gb >= 10 ? `${gb.toFixed(0)} GB` : `${gb.toFixed(1)} GB`;
}

function findSyncOffersForNode(
  summary: ClusterSummarySnapshot,
  targetEnvironmentId: EnvironmentId,
): ReadonlyArray<ClusterLanSyncOffer> {
  const targetNode = summary.nodes.find((n) => n.environmentId === targetEnvironmentId);
  const installed = new Set((targetNode?.availableModels ?? []).map((m) => m.modelId));
  const seen = new Set<string>();
  const offers: Array<ClusterLanSyncOffer> = [];

  for (const node of summary.nodes) {
    if (node.environmentId === targetEnvironmentId || node.status === "offline") continue;
    for (const model of node.availableModels) {
      if (installed.has(model.modelId) || seen.has(model.modelId)) continue;
      seen.add(model.modelId);
      offers.push({
        tag: model.modelId,
        sourceEnvironmentId: node.environmentId,
        sourceLabel: node.label,
        ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
      });
    }
  }
  return offers;
}

function nodeMemorySummary(node: ClusterNodeTelemetry): {
  readonly label: string;
  readonly usedGb: number;
  readonly totalGb: number;
  readonly availableGb: number;
  readonly percent: number;
} {
  const hasVram =
    node.memory.vramTotalGb !== undefined &&
    node.memory.vramUsedGb !== undefined &&
    node.memory.vramTotalGb > 0;
  const usedGb = hasVram ? node.memory.vramUsedGb! : node.memory.usedGb;
  const totalGb = hasVram ? node.memory.vramTotalGb! : node.memory.totalGb;
  const availableGb = hasVram ? Math.max(0, totalGb - usedGb) : node.memory.availableGb;
  const percent = totalGb > 0 ? Math.min(100, Math.round((usedGb / totalGb) * 100)) : 0;
  const label = hasVram ? "VRAM" : node.memory.unifiedMemory ? "Unified RAM" : "System RAM";
  return { label, usedGb, totalGb, availableGb, percent };
}

export const ComputeClusterPanelView = memo(function ComputeClusterPanelView({
  summary,
  busy = false,
  pullsByNode,
  manualSyncPrompt = null,
  onRefresh,
  onSwitchModel,
  onUnloadModel,
  onSyncOverLan,
  onSubmitManualSyncUrl,
  onDismissManualSyncPrompt,
}: ComputeClusterPanelViewProps) {
  const [activeTab, setActiveTab] = useState<"library" | "activity">("library");
  const [manualSourceUrl, setManualSourceUrl] = useState("");
  const totalClusterVramGb = summary.nodes.reduce(
    (sum, node) => sum + (node.memory.vramTotalGb ?? 0),
    0,
  );
  const totalClusterRamGb = summary.nodes.reduce((sum, node) => sum + node.memory.totalGb, 0);
  const usableFreeLabel =
    totalClusterVramGb > 0
      ? `${Math.round(summary.totalAvailableMemoryGb)} GB VRAM free / ${Math.round(totalClusterVramGb)} GB VRAM (${Math.round(totalClusterRamGb)} GB RAM)`
      : totalClusterRamGb > 0
        ? `${Math.round(summary.totalAvailableMemoryGb)} GB free / ${Math.round(totalClusterRamGb)} GB Memory you can use`
        : `${Math.round(summary.totalAvailableMemoryGb)} GB Memory you can use`;
  const capacityRoute = useMemo(
    () =>
      summary.onlineCount > 0
        ? routePromptCapacity(summary.nodes, { prompt: "cluster capacity check" })
        : null,
    [summary.nodes, summary.onlineCount],
  );

  return (
    <section
      data-slot="compute-cluster-panel"
      aria-label="Compute Cluster"
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs"
    >
      {/* Header Strip: Online | Offline | X GB Memory you can use */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <CpuIcon className="size-4 text-info-foreground" aria-hidden />
            <h2 className="text-sm font-semibold tracking-tight">Compute Cluster</h2>
          </div>
          <div
            data-slot="cluster-header-strip"
            className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <span className="size-2 rounded-full bg-success" aria-hidden />
              <span>{summary.onlineCount} Online</span>
            </span>
            <span aria-hidden className="opacity-40">
              |
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-muted-foreground/50" aria-hidden />
              <span>{summary.offlineCount} Offline</span>
            </span>
            <span aria-hidden className="opacity-40">
              |
            </span>
            <span
              data-slot="cluster-usable-memory"
              className="font-mono font-semibold text-info-foreground"
            >
              {usableFreeLabel}
            </span>
            {capacityRoute?.fits ? (
              <>
                <span aria-hidden className="opacity-40">
                  |
                </span>
                <span data-slot="cluster-capacity-route" className="text-muted-foreground">
                  Ready: {capacityRoute.selectedModelId ?? "cluster"}
                </span>
              </>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="Compute cluster view tabs"
            className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "library"}
              onClick={() => setActiveTab("library")}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                activeTab === "library"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <HardDriveIcon className="size-3.5" aria-hidden />
              <span>Library</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "activity"}
              onClick={() => setActiveTab("activity")}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors",
                activeTab === "activity"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <ActivityIcon className="size-3.5" aria-hidden />
              <span>Activity</span>
            </button>
          </div>

          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={onRefresh}
            aria-label="Refresh compute cluster telemetry"
          >
            <RefreshCwIcon className={cn("size-3.5", busy && "animate-spin")} aria-hidden />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      {manualSyncPrompt !== null ? (
        <div
          data-slot="lan-sync-manual-url-prompt"
          role="alert"
          className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning-surface p-3 text-xs text-warning-foreground"
        >
          <div className="font-medium">
            Enter a reachable LAN or Tailscale URL for {manualSyncPrompt.sourceLabel} to sync{" "}
            <span className="font-mono">{manualSyncPrompt.tag}</span>
          </div>
          <p className="text-3xs opacity-90">{manualSyncPrompt.reason}</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!manualSourceUrl.trim()) return;
              onSubmitManualSyncUrl?.(
                manualSyncPrompt.sourceEnvironmentId,
                manualSyncPrompt.targetEnvironmentId,
                manualSyncPrompt.tag,
                manualSourceUrl.trim(),
              );
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              type="url"
              value={manualSourceUrl}
              onChange={(event) => setManualSourceUrl(event.target.value)}
              placeholder="http://192.168.1.42:3773 or https://node.tailnet.ts.net"
              aria-label="Reachable LAN or Tailscale peer URL"
              className="min-w-56 flex-1 rounded-md border border-input bg-card px-2.5 py-1 font-mono text-2xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:border-ring"
            />
            <Button type="submit" size="xs" disabled={busy || !manualSourceUrl.trim()}>
              Sync via URL
            </Button>
            {onDismissManualSyncPrompt ? (
              <Button type="button" size="xs" variant="ghost" onClick={onDismissManualSyncPrompt}>
                Cancel
              </Button>
            ) : null}
          </form>
        </div>
      ) : null}

      {summary.nodes.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
          No connected compute nodes detected yet. Pair another computer to pool local memory and
          sync models over LAN.
        </div>
      ) : activeTab === "library" ? (
        <div data-slot="cluster-library-tab" className="flex flex-col gap-3">
          {summary.nodes.map((node) => {
            const mem = nodeMemorySummary(node);
            const loadedKeys = new Set(
              node.loadedModels.map((m) => `${m.serverId}\u0000${m.modelId}`),
            );
            const syncOffers =
              node.status === "offline" ? [] : findSyncOffersForNode(summary, node.environmentId);
            const nodePulls = pullsByNode?.get(node.environmentId) ?? [];

            return (
              <div
                key={node.environmentId}
                data-slot="cluster-node-card"
                className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/30 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate text-xs font-semibold text-foreground">
                      {node.label}
                    </span>
                    <span
                      className={cn(
                        "inline-flex items-center rounded-full px-1.5 py-0.5 text-3xs font-medium capitalize",
                        node.status === "online"
                          ? "bg-success/15 text-success-foreground"
                          : node.status === "degraded"
                            ? "bg-warning-surface text-warning-foreground"
                            : "bg-muted text-muted-foreground",
                      )}
                    >
                      {node.status}
                    </span>
                    {node.isLocalHost ? (
                      <span className="rounded bg-info/12 px-1.5 py-0.5 font-mono text-3xs text-info-foreground">
                        This computer
                      </span>
                    ) : null}
                  </div>

                  {node.status !== "offline" ? (
                    <div className="flex items-center gap-2 font-mono text-3xs text-muted-foreground">
                      {node.tokensPerSecond !== null ? (
                        <span className="inline-flex items-center gap-1 text-success-foreground">
                          <FlameIcon className="size-3" aria-hidden />
                          {node.tokensPerSecond.toFixed(1)} tok/s
                        </span>
                      ) : null}
                      <span>
                        {mem.label}: {mem.usedGb.toFixed(1)} / {mem.totalGb.toFixed(0)} GB (
                        {mem.availableGb.toFixed(1)} GB free)
                      </span>
                    </div>
                  ) : null}
                </div>

                {node.status !== "offline" && mem.totalGb > 0 ? (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width] duration-300",
                        mem.percent >= 90
                          ? "bg-error"
                          : mem.percent >= 75
                            ? "bg-warning"
                            : "bg-success",
                      )}
                      style={{ width: `${mem.percent}%` }}
                    />
                  </div>
                ) : null}

                {node.status === "offline" ? (
                  <p className="text-xs text-muted-foreground">
                    Node is currently offline. Reconnect to manage or sync models.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {node.availableModels.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        No local models installed on this node yet.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-1">
                        {node.availableModels.map((model) => {
                          const key = `${model.serverId}\u0000${model.modelId}`;
                          const isLoaded = loadedKeys.has(key);
                          const sizeLabel = formatSizeGb(model.sizeBytes);
                          return (
                            <div
                              key={key}
                              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-card px-2.5 py-1.5 text-xs"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    isLoaded ? "bg-success" : "bg-muted-foreground/40",
                                  )}
                                  aria-hidden
                                />
                                <span className="truncate font-mono font-medium">
                                  {model.modelId}
                                </span>
                                {model.quantization ? (
                                  <span className="rounded bg-muted px-1 py-0.5 font-mono text-3xs text-muted-foreground">
                                    {model.quantization}
                                  </span>
                                ) : null}
                                {sizeLabel ? (
                                  <span className="font-mono text-3xs text-muted-foreground">
                                    {sizeLabel}
                                  </span>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={busy}
                                  aria-label={`Load ${model.modelId} on ${node.label}`}
                                  onClick={() =>
                                    onSwitchModel(node.environmentId, model.serverId, model.modelId)
                                  }
                                  className="cursor-pointer rounded border border-border bg-muted px-2 py-0.5 font-mono text-3xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                                >
                                  Load
                                </button>
                                {isLoaded ? (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    aria-label={`Unload ${model.modelId} on ${node.label}`}
                                    onClick={() =>
                                      onUnloadModel(
                                        node.environmentId,
                                        model.serverId,
                                        model.modelId,
                                      )
                                    }
                                    className="inline-flex cursor-pointer items-center gap-1 rounded border border-error/30 bg-error-surface px-2 py-0.5 font-mono text-3xs font-medium text-error-foreground transition-colors hover:bg-error/20 disabled:opacity-50"
                                  >
                                    <PowerOffIcon className="size-2.5" aria-hidden />
                                    Unload
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* LAN Sync Offers from Peer Nodes */}
                    {syncOffers.length > 0 ? (
                      <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                        <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Available from Cluster Peers (LAN Sync)
                        </span>
                        {syncOffers.map((offer) => {
                          const pull = nodePulls.find((p) => p.tag === offer.tag);
                          const isSyncing =
                            pull?.status === "queued" ||
                            pull?.status === "transferring" ||
                            pull?.status === "verifying";
                          const sizeLabel = formatSizeGb(offer.sizeBytes);
                          return (
                            <div
                              key={`${node.environmentId}\u0000${offer.tag}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-card/60 px-2.5 py-1.5 text-xs"
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate font-mono">{offer.tag}</span>
                                <span className="text-3xs text-muted-foreground">
                                  from {offer.sourceLabel}
                                </span>
                                {sizeLabel ? (
                                  <span className="font-mono text-3xs text-muted-foreground">
                                    {sizeLabel}
                                  </span>
                                ) : null}
                              </div>
                              <div className="flex items-center gap-2">
                                {pull ? (
                                  <span
                                    data-slot="lan-sync-status"
                                    className="font-mono text-3xs text-muted-foreground"
                                  >
                                    {pull.status}
                                    {pull.totalBytes > 0
                                      ? ` (${Math.round((pull.bytesTransferred / pull.totalBytes) * 100)}%)`
                                      : ""}
                                    {pull.error ? `: ${pull.error}` : ""}
                                  </span>
                                ) : null}
                                <button
                                  type="button"
                                  disabled={busy || isSyncing}
                                  aria-label={`Sync ${offer.tag} to ${node.label} over LAN`}
                                  onClick={() =>
                                    onSyncOverLan(
                                      offer.sourceEnvironmentId,
                                      node.environmentId,
                                      offer.tag,
                                    )
                                  }
                                  className="inline-flex cursor-pointer items-center gap-1 rounded border border-info/40 bg-info/10 px-2 py-0.5 text-3xs font-medium text-info-foreground transition-colors hover:bg-info/20 disabled:opacity-50"
                                >
                                  <ArrowDownToLineIcon className="size-3" aria-hidden />
                                  <span>
                                    {isSyncing ? "Syncing…" : "Sync to this node over LAN"}
                                  </span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div data-slot="cluster-activity-tab" className="flex flex-col gap-2.5">
          {summary.nodes.map((node) => {
            const nodePulls = pullsByNode?.get(node.environmentId) ?? [];
            return (
              <div
                key={node.environmentId}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{node.label}</span>
                  <span className="font-mono text-3xs text-muted-foreground">
                    Queue depth: {node.activeQueueDepth} · Loaded: {node.loadedModels.length}
                  </span>
                </div>
                {node.activeModel ? (
                  <div className="text-3xs text-muted-foreground">
                    Active model:{" "}
                    <span className="font-mono font-medium text-foreground">
                      {node.activeModel.modelId}
                    </span>
                  </div>
                ) : (
                  <div className="text-3xs text-muted-foreground">No active model selected.</div>
                )}
                {nodePulls.length > 0 ? (
                  <div className="flex flex-col gap-1 border-t border-border/60 pt-1.5">
                    {nodePulls.map((pull) => (
                      <div
                        key={pull.tag}
                        className="flex items-center justify-between font-mono text-3xs"
                      >
                        <span>LAN Sync: {pull.tag}</span>
                        <span className="text-muted-foreground">
                          {pull.status}
                          {pull.totalBytes > 0
                            ? ` (${pull.bytesTransferred}/${pull.totalBytes} B)`
                            : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});

export interface ComputeClusterPanelProps {
  readonly controller?: ComputeClusterPanelViewProps;
}

export const ComputeClusterPanel = memo(function ComputeClusterPanel({
  controller,
}: ComputeClusterPanelProps) {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const runCollectClusterSummary = useAtomCommand(collectClusterSummaryCommand, {
    label: "fetch cluster capacity",
    reportFailure: false,
  });
  const switchModel = useAtomCommand(remoteSwitchModelCommand, {
    label: "load cluster model",
    reportFailure: false,
  });
  const unloadModel = useAtomCommand(remoteUnloadModelCommand, {
    label: "unload cluster model",
    reportFailure: false,
  });
  const runInitiateLanSync = useAtomCommand(lanModelSyncCommand, {
    label: "sync model over LAN",
    reportFailure: false,
  });
  const getPeerPullStatus = useAtomCommand(clusterTelemetryAtoms.getPeerPullStatusCommand, {
    label: "poll LAN peer pull status",
    reportFailure: false,
  });

  const [nodes, setNodes] = useState<ReadonlyArray<ClusterNodeTelemetry>>([]);
  const [capturedAt, setCapturedAt] = useState<string>(() => new Date().toISOString());
  const [pullsByNode, setPullsByNode] = useState<
    ReadonlyMap<EnvironmentId, ReadonlyArray<LanModelSyncPullState>>
  >(() => new Map());
  const [manualSyncPrompt, setManualSyncPrompt] = useState<LanSyncManualPrompt | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchClusterState = useCallback(async () => {
    const descriptors: ReadonlyArray<ClusterNodeDescriptor> = environments.map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      isLocalHost: env.environmentId === primaryEnvironmentId,
      connected: env.connection.phase === "connected",
      lastSeenAt: null,
    }));
    const summaryRes = await runCollectClusterSummary(descriptors).catch(() => null);
    const nextNodes: ReadonlyArray<ClusterNodeTelemetry> =
      summaryRes && summaryRes._tag === "Success" ? summaryRes.value.nodes : [];

    const nextPulls = new Map<EnvironmentId, ReadonlyArray<LanModelSyncPullState>>();
    await Promise.all(
      environments
        .filter((env) => env.connection.phase === "connected")
        .map(async (env) => {
          const statusRes = await getPeerPullStatus({
            environmentId: env.environmentId,
            input: {},
          }).catch(() => null);
          if (statusRes && statusRes._tag === "Success" && statusRes.value.pulls.length > 0) {
            nextPulls.set(env.environmentId, statusRes.value.pulls);
          }
        }),
    );
    return {
      nextNodes,
      nextPulls,
      nextCapturedAt:
        summaryRes && summaryRes._tag === "Success"
          ? summaryRes.value.capturedAt
          : new Date().toISOString(),
    };
  }, [environments, getPeerPullStatus, primaryEnvironmentId, runCollectClusterSummary]);

  const refreshCluster = useCallback(async () => {
    if (controller !== undefined) return;
    setBusy(true);
    try {
      const { nextNodes, nextPulls, nextCapturedAt } = await fetchClusterState();
      setNodes(nextNodes);
      setPullsByNode(nextPulls);
      setCapturedAt(nextCapturedAt);
    } finally {
      setBusy(false);
    }
  }, [controller, fetchClusterState]);

  useEffect(() => {
    if (controller !== undefined) return;
    let cancelled = false;
    void fetchClusterState().then(({ nextNodes, nextPulls, nextCapturedAt }) => {
      if (cancelled) return;
      setNodes(nextNodes);
      setPullsByNode(nextPulls);
      setCapturedAt(nextCapturedAt);
    });
    return () => {
      cancelled = true;
    };
  }, [controller, fetchClusterState]);

  const handleSwitchModel = useCallback(
    async (envId: EnvironmentId, serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const res = await switchModel({
          environmentId: envId,
          serverId,
          modelId,
        }).catch(() => null);
        if (res && res._tag === "Success") {
          toastManager.add({ type: "success", title: `Loaded ${modelId}` });
          void refreshCluster();
        }
      } finally {
        setBusy(false);
      }
    },
    [refreshCluster, switchModel],
  );

  const handleUnloadModel = useCallback(
    async (envId: EnvironmentId, serverId: InferenceServerId, modelId: string) => {
      setBusy(true);
      try {
        const res = await unloadModel({
          environmentId: envId,
          serverId,
          modelId,
        }).catch(() => null);
        if (res && res._tag === "Success") {
          toastManager.add({
            type: res.value.unloaded ? "info" : "warning",
            title: res.value.unloaded ? `Unloaded ${modelId}` : `Unload ${modelId}`,
            description: res.value.message,
          });
          void refreshCluster();
        }
      } finally {
        setBusy(false);
      }
    },
    [refreshCluster, unloadModel],
  );

  const handleSyncOverLan = useCallback(
    async (
      sourceEnvId: EnvironmentId,
      targetEnvId: EnvironmentId,
      tag: string,
      explicitOverrideUrl?: string,
    ) => {
      const sourceEnv = environments.find((env) => env.environmentId === sourceEnvId);
      const prepared = readPreparedConnection(sourceEnvId);
      const routeHttpBaseUrls = sourceEnv
        ? connectionRoutes(sourceEnv.entry)
            .map((route) => routeHttpBaseUrl(route))
            .filter((url): url is string => url !== null)
        : [];
      const directEndpointHttpBaseUrls =
        sourceEnv?.serverConfig?.directEndpoints?.map((endpoint) => endpoint.httpBaseUrl) ?? [];

      const resolved = resolveLanSyncSourceBaseUrl({
        sourceEnvironmentId: sourceEnvId,
        targetEnvironmentId: targetEnvId,
        ...(sourceEnv?.label !== undefined ? { sourceLabel: sourceEnv.label } : {}),
        ...(explicitOverrideUrl !== undefined ? { explicitOverrideUrl } : {}),
        preparedHttpBaseUrl: prepared?.httpBaseUrl ?? null,
        routeHttpBaseUrls,
        directEndpointHttpBaseUrls,
      });

      if (!resolved.ok) {
        setManualSyncPrompt({
          sourceEnvironmentId: sourceEnvId,
          targetEnvironmentId: targetEnvId,
          sourceLabel: sourceEnv?.label ?? "Source node",
          tag,
          reason: resolved.reason,
        });
        toastManager.add({
          type: "error",
          title: "Reachable LAN/Tailscale URL required",
          description: resolved.reason,
        });
        return;
      }

      setManualSyncPrompt(null);
      setBusy(true);
      try {
        const syncRes = await runInitiateLanSync({
          sourceEnvironmentId: sourceEnvId,
          sourceBaseUrl: resolved.sourceBaseUrl,
          targetEnvironmentId: targetEnvId,
          tag,
        }).catch(() => null);
        if (!syncRes || syncRes._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: `Could not start LAN sync for ${tag}`,
          });
          return;
        }
        toastManager.add({
          type: "info",
          title: `Syncing ${tag} over LAN`,
          description: `Transferring from ${resolved.sourceBaseUrl} with SHA-256 verification.`,
        });
        void refreshCluster();
      } finally {
        setBusy(false);
      }
    },
    [environments, refreshCluster, runInitiateLanSync],
  );

  const summary = useMemo<ClusterSummarySnapshot>(() => {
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
      const mem = nodeMemorySummary(node);
      totalUsableMemoryGb += mem.totalGb;
      usedMemoryGb += mem.usedGb;
      totalAvailableMemoryGb += mem.availableGb;
    }

    return {
      capturedAt,
      onlineCount,
      offlineCount,
      totalUsableMemoryGb: Number(totalUsableMemoryGb.toFixed(1)),
      usedMemoryGb: Number(usedMemoryGb.toFixed(1)),
      totalAvailableMemoryGb: Number(totalAvailableMemoryGb.toFixed(1)),
      nodes,
    };
  }, [capturedAt, nodes]);

  if (controller !== undefined) {
    return <ComputeClusterPanelView {...controller} />;
  }

  return (
    <ComputeClusterPanelView
      summary={summary}
      busy={busy}
      pullsByNode={pullsByNode}
      manualSyncPrompt={manualSyncPrompt}
      onRefresh={() => void refreshCluster()}
      onSwitchModel={(envId, serverId, modelId) => void handleSwitchModel(envId, serverId, modelId)}
      onUnloadModel={(envId, serverId, modelId) => void handleUnloadModel(envId, serverId, modelId)}
      onSyncOverLan={(sourceEnvId, targetEnvId, tag) =>
        void handleSyncOverLan(sourceEnvId, targetEnvId, tag)
      }
      onSubmitManualSyncUrl={(sourceEnvId, targetEnvId, tag, url) =>
        void handleSyncOverLan(sourceEnvId, targetEnvId, tag, url)
      }
      onDismissManualSyncPrompt={() => setManualSyncPrompt(null)}
    />
  );
});
