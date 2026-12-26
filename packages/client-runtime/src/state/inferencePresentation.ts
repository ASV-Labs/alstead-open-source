import type {
  InferenceRequestPurpose,
  InferenceServerId,
  InferenceServerSnapshot,
  InferenceStopReason,
  InferenceThreadLastRequest,
  InferenceUsageRow,
  InferenceUsageWindow,
} from "@alstead/contracts";
import { formatPercent, formatTokens } from "@alstead/shared/usageFormat";

// Measurements the gateway records per request.

/** Shown for a measurement the gateway did not record; an en dash, as product copy avoids em dashes. */
const MISSING_MEASUREMENT = "–";

export function formatMeasuredSeconds(ms: number | null): string {
  if (ms === null) return MISSING_MEASUREMENT;
  const seconds = ms / 1000;
  const digits = seconds < 0.1 ? 2 : seconds < 10 ? 1 : 0;
  return `${seconds.toFixed(digits)} s`;
}

export function formatTokensPerSecond(rate: number | null): string {
  if (rate === null) return MISSING_MEASUREMENT;
  return `${rate.toFixed(rate < 10 ? 1 : 0)} tok/s`;
}

export function formatCachedShare(share: number | null): string {
  return share === null ? MISSING_MEASUREMENT : formatPercent(share, 0);
}

/** The cached part of a prompt, or null when it cannot be known. */
export function cachedPromptShare(
  promptTokens: number | null,
  cachedPromptTokens: number | null,
): number | null {
  if (promptTokens === null || cachedPromptTokens === null || promptTokens <= 0) return null;
  return Math.min(1, cachedPromptTokens / promptTokens);
}

// Thread details → Last request. The request log holds no prompt text, so neither does this.

/** "cached 80%", or null when the server did not report cache use. */
export function formatLastRequestCached(last: InferenceThreadLastRequest): string | null {
  const share = cachedPromptShare(last.promptTokens, last.cachedPromptTokens);
  return share === null ? null : `cached ${formatCachedShare(share)}`;
}

/** "12.3K prompt · cached 80% · TTFT 1.2 s" */
export function formatLastRequestCompact(last: InferenceThreadLastRequest): string {
  const prompt = last.promptTokens === null ? MISSING_MEASUREMENT : formatTokens(last.promptTokens);
  const cached = formatLastRequestCached(last);
  return [
    `${prompt} prompt`,
    ...(cached === null ? [] : [cached]),
    `TTFT ${formatMeasuredSeconds(last.ttftMs)}`,
  ].join(" · ");
}

/** "35 tok/s · waited 0.4 s" */
export function formatLastRequestTiming(last: InferenceThreadLastRequest): string {
  return [
    formatTokensPerSecond(last.decodeTokensPerSecond),
    `waited ${formatMeasuredSeconds(last.queueWaitMs)}`,
  ].join(" · ");
}

/** "Served by spark1 (fallback from rtx)" */
export function formatLastRequestServer(
  last: InferenceThreadLastRequest,
  serverName: (id: InferenceServerId) => string,
): string {
  const served = `Served by ${serverName(last.serverId)}`;
  return last.fallbackFrom === undefined
    ? served
    : `${served} (fallback from ${serverName(last.fallbackFrom)})`;
}

/**
 * What differs from the thread's previous request. These are observations, not causes: a cache
 * miss can have others. The prefix fingerprint covers both the instructions and the tools.
 */
const STOPPED: Readonly<Record<InferenceStopReason, string>> = {
  loop: "Stopped by Alstead Workshop: the reply kept repeating the same text",
  "reasoning-limit": "Stopped by Alstead Workshop: the reply reasoned at length without answering",
  idle: "Stopped by Alstead Workshop: the model server sent nothing for 5 minutes",
  "max-duration":
    "Stopped by Alstead Workshop: the run exceeded the 2-hour maximum duration ceiling",
};

export function lastRequestObservations(last: InferenceThreadLastRequest): ReadonlyArray<string> {
  return [
    ...(last.stopReason === undefined ? [] : [STOPPED[last.stopReason]]),
    ...(last.staticPrefixChanged === true
      ? ["Instructions or tools changed since the previous request"]
      : []),
    ...(last.serverChanged === true ? ["Different model server than the previous request"] : []),
  ];
}

/** A model server's display name from the computer's snapshots, or its id once it is removed. */
export function inferenceServerSnapshotName(
  servers: ReadonlyArray<InferenceServerSnapshot> | null | undefined,
  id: InferenceServerId,
): string {
  return servers?.find((server) => server.id === id)?.displayName ?? id;
}

// Usage → Local compute.

const PURPOSE_ORDER: Readonly<Record<InferenceRequestPurpose, number>> = {
  interactive: 0,
  scheduled: 1,
  persistent: 2,
  background: 3,
};

export const INFERENCE_PURPOSE_LABELS: Readonly<Record<InferenceRequestPurpose, string>> = {
  interactive: "Chat",
  scheduled: "Scheduled",
  persistent: "Persistent",
  background: "Background",
};

export const LOCAL_COMPUTE_WINDOWS: ReadonlyArray<InferenceUsageWindow> = ["24h", "7d"];

export const LOCAL_COMPUTE_WINDOW_LABELS: Readonly<Record<InferenceUsageWindow, string>> = {
  "24h": "24 hours",
  "7d": "7 days",
};

export const LOCAL_COMPUTE_FOOTNOTE =
  "Measured by Alstead Workshop's gateway; tools calling your model server directly are not counted.";

export interface LocalComputeTotals {
  readonly requests: number;
  readonly failed: number;
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  /** Prompt tokens of requests whose server reported cache use; older servers omit it. */
  readonly promptTokensWithCacheData: number;
  readonly completionTokens: number;
}

export interface LocalComputeGroup {
  readonly key: string;
  readonly serverName: string;
  readonly model: string;
  readonly totals: LocalComputeTotals;
  /** One row per purpose; percentiles cannot be combined across them, so each keeps its own. */
  readonly rows: ReadonlyArray<InferenceUsageRow>;
}

export function sumLocalCompute(rows: ReadonlyArray<InferenceUsageRow>): LocalComputeTotals {
  return rows.reduce(
    (totals, row) => ({
      requests: totals.requests + row.requests,
      failed: totals.failed + row.failed,
      promptTokens: totals.promptTokens + row.promptTokens,
      cachedPromptTokens: totals.cachedPromptTokens + row.cachedPromptTokens,
      promptTokensWithCacheData:
        totals.promptTokensWithCacheData + (row.promptTokensWithCacheData ?? 0),
      completionTokens: totals.completionTokens + row.completionTokens,
    }),
    {
      requests: 0,
      failed: 0,
      promptTokens: 0,
      cachedPromptTokens: 0,
      promptTokensWithCacheData: 0,
      completionTokens: 0,
    },
  );
}

/** Cached over prompt tokens of requests that reported cache use; null when none did. */
export function localComputeCachedShare(
  totals: Pick<LocalComputeTotals, "cachedPromptTokens" | "promptTokensWithCacheData">,
): number | null {
  if (totals.promptTokensWithCacheData <= 0) return null;
  return Math.min(1, totals.cachedPromptTokens / totals.promptTokensWithCacheData);
}

/** Rows grouped by server and model, busiest first; a removed server keeps its id as its name. */
export function groupLocalCompute(
  rows: ReadonlyArray<InferenceUsageRow>,
  servers: ReadonlyArray<InferenceServerSnapshot> | null,
): ReadonlyArray<LocalComputeGroup> {
  const groups = new Map<string, InferenceUsageRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.serverId, row.model]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  // Hermes lacks toSorted, so this sorts copies for mobile.
  return [...groups.entries()]
    .map(([key, groupRows]) => {
      const first = groupRows[0]!;
      return {
        key,
        serverName: inferenceServerSnapshotName(servers, first.serverId),
        model: first.model,
        totals: sumLocalCompute(groupRows),
        rows: [...groupRows].sort((a, b) => PURPOSE_ORDER[a.purpose] - PURPOSE_ORDER[b.purpose]),
      };
    })
    .sort(
      (a, b) =>
        b.totals.requests - a.totals.requests ||
        a.serverName.localeCompare(b.serverName) ||
        a.model.localeCompare(b.model),
    );
}

/** A distribution cell's value, or the missing mark when nothing was measured. */
export function formatLocalComputeDistribution(
  distribution: { readonly n: number; readonly p50: number | null; readonly p95: number | null },
  kind: "seconds" | "rate",
): string {
  if (distribution.n === 0) return MISSING_MEASUREMENT;
  return kind === "rate"
    ? formatTokensPerSecond(distribution.p50)
    : `${formatMeasuredSeconds(distribution.p50)} / ${formatMeasuredSeconds(distribution.p95)}`;
}
