import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, InferenceUsageRow, InferenceUsageWindow } from "@t3tools/contracts";
import {
  INFERENCE_PURPOSE_LABELS,
  LOCAL_COMPUTE_FOOTNOTE,
  LOCAL_COMPUTE_WINDOWS,
  LOCAL_COMPUTE_WINDOW_LABELS,
  type LocalComputeTotals,
  formatCachedShare,
  formatLocalComputeDistribution,
  groupLocalCompute,
  localComputeCachedShare,
  sumLocalCompute,
} from "@t3tools/client-runtime/state/inference-presentation";
import { formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { environmentsWithInferenceGatewayAtom, inferenceUsageAtom } from "../../state/inference";
import { serverEnvironment } from "../../state/server";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const COLUMN_COUNT = 8;

/**
 * Requests Workshop's gateway sent to the user's own model servers. Renders nothing unless a
 * selected computer runs the gateway and has a model server registered.
 */
export function UsageLocalCompute({
  environments,
  initialWindow,
  reads,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly initialWindow: InferenceUsageWindow;
  /** Changes when the page's Refresh runs, so the shown tables read again. */
  readonly reads: number;
}) {
  const [window, setWindow] = useState(initialWindow);
  const withGateway = useAtomValue(
    environmentsWithInferenceGatewayAtom(
      JSON.stringify(environments.map((environment) => environment.environmentId)),
    ),
  );
  if (withGateway.length === 0) return null;
  const shown = environments.filter((environment) =>
    withGateway.includes(environment.environmentId),
  );
  return (
    <section className="mt-8 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">Local compute</h2>
        <ToggleGroup
          aria-label="Local compute period"
          variant="segmented"
          value={[window]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "24h" || value === "7d") setWindow(value);
          }}
        >
          {LOCAL_COMPUTE_WINDOWS.map((option) => (
            <Toggle key={option} value={option}>
              {option}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      {shown.map((environment) => (
        <EnvironmentLocalCompute
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={shown.length > 1 ? environment.label : null}
          window={window}
          reads={reads}
        />
      ))}
      <p className="text-xs text-muted-foreground">{LOCAL_COMPUTE_FOOTNOTE}</p>
    </section>
  );
}

function EnvironmentLocalCompute({
  environmentId,
  label,
  window,
  reads,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly window: InferenceUsageWindow;
  readonly reads: number;
}) {
  const canRead = useAtomValue(serverEnvironment.getInferenceUsage.permissionAtom(environmentId));
  return (
    <div className="flex flex-col gap-1">
      {label ? <h3 className="text-xs font-medium text-muted-foreground">{label}</h3> : null}
      {canRead ? (
        <LocalComputeTable environmentId={environmentId} window={window} reads={reads} />
      ) : (
        <p className="py-4 text-sm text-muted-foreground">
          This connection cannot read local compute usage.
        </p>
      )}
    </div>
  );
}

function LocalComputeTable({
  environmentId,
  window,
  reads,
}: {
  readonly environmentId: EnvironmentId;
  readonly window: InferenceUsageWindow;
  readonly reads: number;
}) {
  const usageAtom = inferenceUsageAtom({ environmentId, window });
  const result = useAtomValue(usageAtom);
  const refresh = useAtomRefresh(usageAtom);
  // A refresh keeps the shown figures, marked busy, until the new ones land.
  const readCount = useRef(reads);
  useEffect(() => {
    if (readCount.current === reads) return;
    readCount.current = reads;
    refresh();
  }, [refresh, reads]);
  const servers = useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId));
  const summary = AsyncResult.getOrElse(result, () => null);
  const groups = summary === null ? [] : groupLocalCompute(summary.rows, servers);
  const message =
    summary !== null
      ? groups.length === 0
        ? `No requests through Alstead Workshop in the last ${LOCAL_COMPUTE_WINDOW_LABELS[window]}.`
        : null
      : result._tag === "Failure"
        ? "This computer could not report local compute usage."
        : "Loading…";
  return (
    <div
      className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      role="region"
      aria-label="Local compute by model server and model"
      aria-busy={result.waiting}
      tabIndex={0}
    >
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pl-2 text-left font-normal">Model server · model</th>
            <th className="py-2 pl-4 font-normal">Requests (failed)</th>
            <th className="py-2 pl-4 font-normal">Prompt</th>
            <th className="py-2 pl-4 font-normal">Cached</th>
            <th className="py-2 pl-4 font-normal">Output</th>
            <th className="py-2 pl-4 font-normal">Time to first token p50 / p95</th>
            <th className="py-2 pl-4 font-normal">Decode p50</th>
            <th className="py-2 pr-2 pl-4 font-normal">Queue wait p50 / p95</th>
          </tr>
        </thead>
        <tbody>
          {message !== null ? (
            <tr>
              <td colSpan={COLUMN_COUNT} className="py-6 text-center text-muted-foreground">
                {message}
              </td>
            </tr>
          ) : (
            groups.map((group) => (
              <LocalComputeGroupRows
                key={group.key}
                name={`${group.serverName} · ${group.model}`}
                totals={group.totals}
                rows={group.rows}
              />
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

function LocalComputeGroupRows({
  name,
  totals,
  rows,
}: {
  readonly name: string;
  readonly totals: LocalComputeTotals;
  readonly rows: ReadonlyArray<InferenceUsageRow>;
}) {
  const single = rows.length === 1 ? rows[0]! : null;
  return (
    <>
      <tr className="border-b border-border/50 text-right text-muted-foreground tabular-nums">
        <td className="py-2 pl-2 text-left text-foreground">
          {name}
          {single ? (
            <span className="ms-2 text-xs text-muted-foreground">
              {INFERENCE_PURPOSE_LABELS[single.purpose]}
            </span>
          ) : null}
        </td>
        <CountCells totals={totals} />
        {single ? (
          <MeasuredCells row={single} />
        ) : (
          <td colSpan={3} className="py-2 pr-2 pl-4 text-xs">
            By purpose below
          </td>
        )}
      </tr>
      {single
        ? null
        : rows.map((row) => (
            <tr
              key={row.purpose}
              className="border-b border-border/50 text-right text-muted-foreground tabular-nums"
            >
              <td className="py-1.5 pl-6 text-left text-xs">
                {INFERENCE_PURPOSE_LABELS[row.purpose]}
              </td>
              <CountCells totals={sumLocalCompute([row])} />
              <MeasuredCells row={row} />
            </tr>
          ))}
    </>
  );
}

function CountCells({ totals }: { readonly totals: LocalComputeTotals }) {
  return (
    <>
      <td className="py-2 pl-4">
        {formatCount(totals.requests)}
        <span className={cn("ms-1 text-xs", totals.failed > 0 && "text-warning-foreground")}>
          ({formatCount(totals.failed)})
        </span>
      </td>
      <td className="py-2 pl-4">{formatTokens(totals.promptTokens)}</td>
      <td className="py-2 pl-4">{formatCachedShare(localComputeCachedShare(totals))}</td>
      <td className="py-2 pl-4">{formatTokens(totals.completionTokens)}</td>
    </>
  );
}

function MeasuredCells({ row }: { readonly row: InferenceUsageRow }) {
  return (
    <>
      <DistributionCell
        n={row.ttftMs.n}
        value={formatLocalComputeDistribution(row.ttftMs, "seconds")}
      />
      <DistributionCell
        n={row.decodeTokensPerSecond.n}
        value={formatLocalComputeDistribution(row.decodeTokensPerSecond, "rate")}
      />
      <DistributionCell
        n={row.queueWaitMs.n}
        value={formatLocalComputeDistribution(row.queueWaitMs, "seconds")}
        last
      />
    </>
  );
}

function DistributionCell({
  value,
  n,
  last = false,
}: {
  readonly value: string;
  readonly n: number;
  readonly last?: boolean;
}) {
  return (
    <td className={cn("py-2 pl-4", last && "pr-2")}>
      {value}
      <span className="ms-1 text-xs text-muted-foreground/70">n={formatCount(n)}</span>
    </td>
  );
}
