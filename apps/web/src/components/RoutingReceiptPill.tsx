import type { RoutingReceipt, TaskLane } from "@t3tools/contracts";
import {
  BrainIcon,
  Code2Icon,
  EyeIcon,
  ShieldAlertIcon,
  SparklesIcon,
  ZapIcon,
} from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const LANE_META: Record<
  TaskLane,
  {
    readonly label: string;
    readonly badgeClass: string;
    readonly Icon: typeof ZapIcon;
  }
> = {
  quick: {
    label: "Quick",
    badgeClass: "bg-success/15 text-success-foreground border-success/30",
    Icon: ZapIcon,
  },
  code: {
    label: "Code",
    badgeClass: "bg-info/15 text-info-foreground border-info/30",
    Icon: Code2Icon,
  },
  deep: {
    label: "Deep",
    badgeClass: "bg-primary/15 text-primary border-primary/30",
    Icon: BrainIcon,
  },
  vision: {
    label: "Vision",
    badgeClass: "bg-warning-surface text-warning-foreground border-warning/35",
    Icon: EyeIcon,
  },
};

const SCORER_LABELS: Record<RoutingReceipt["scorerMode"], string> = {
  heuristic: "JEV Heuristic",
  "jev-logprob": "JEV Logprobs",
  "manual-override": "Manual",
  "vision-attachment": "Vision Auto",
};

export interface RoutingReceiptPillProps {
  readonly receipt: RoutingReceipt | null;
  readonly variant?: "compact" | "expanded";
  readonly className?: string;
}

export const RoutingReceiptPill = memo(function RoutingReceiptPill({
  receipt,
  variant = "compact",
  className,
}: RoutingReceiptPillProps) {
  if (receipt === null) {
    if (variant === "compact") return null;
    return (
      <div
        data-slot="routing-receipt-empty"
        className={cn(
          "rounded-lg border border-dashed border-border bg-muted/50 px-3 py-2.5 text-xs text-muted-foreground",
          className,
        )}
      >
        No turn routed yet. Send a message or test a prompt below to inspect the live JEV routing
        receipt.
      </div>
    );
  }

  const lane = LANE_META[receipt.decidedLane];
  const LaneIcon = lane.Icon;
  const confidencePct = Math.round(receipt.confidence * 100);

  if (variant === "compact") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              data-slot="routing-receipt-pill"
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-medium leading-none tracking-tight",
                receipt.stakesTriggered
                  ? "border-warning/45 bg-warning-surface text-warning-foreground"
                  : lane.badgeClass,
                className,
              )}
            >
              {receipt.stakesTriggered ? (
                <ShieldAlertIcon className="size-2.5 shrink-0" aria-hidden />
              ) : (
                <LaneIcon className="size-2.5 shrink-0" aria-hidden />
              )}
              <span>{lane.label}</span>
              <span className="opacity-70">{confidencePct}%</span>
            </span>
          }
        />
        <TooltipPopup>{receipt.reason}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <div
      data-slot="routing-receipt-card"
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border bg-muted/50 p-2.5 text-xs text-foreground",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-semibold uppercase tracking-wide",
              lane.badgeClass,
            )}
          >
            <LaneIcon className="size-3 shrink-0" aria-hidden />
            {lane.label}
          </span>
          <span className="font-mono text-3xs text-muted-foreground">tier:{receipt.tier}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 font-mono text-3xs text-muted-foreground">
          <SparklesIcon className="size-3 text-info-foreground" aria-hidden />
          <span>{SCORER_LABELS[receipt.scorerMode]}</span>
          <span>·</span>
          <span>{confidencePct}%</span>
          <span>·</span>
          <span>{receipt.latencyMs.toFixed(1)}ms</span>
        </div>
      </div>

      {receipt.stakesTriggered ? (
        <div
          role="status"
          data-slot="routing-receipt-stakes"
          className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning-surface px-2 py-1.5 text-2xs text-warning-foreground"
        >
          <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <span className="font-semibold">Stakes Guard Active (High-Stakes Escalation)</span>
            {receipt.stakesCategories.length > 0 ? (
              <span className="ml-1 font-mono text-3xs opacity-90">
                [{receipt.stakesCategories.join(", ")}]
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-1 text-2xs">
        <span className="truncate font-mono font-medium">{receipt.selectedModel}</span>
        <span
          className={cn(
            "rounded px-1.5 py-0.5 font-mono text-3xs",
            receipt.isLocal
              ? "bg-success/15 text-success-foreground"
              : "bg-secondary text-secondary-foreground",
          )}
        >
          {receipt.isLocal ? "Local" : "Cloud Fallback"}
        </span>
      </div>

      <p className="text-2xs leading-snug text-muted-foreground">{receipt.reason}</p>

      {receipt.fallbackNote ? (
        <p className="rounded bg-warning-surface px-2 py-1 font-mono text-3xs text-warning-foreground">
          {receipt.fallbackNote}
        </p>
      ) : null}

      {receipt.tokensPerSecond !== undefined || receipt.unifiedRamGb !== undefined ? (
        <div className="flex items-center gap-3 border-t border-border/70 pt-1.5 font-mono text-3xs text-muted-foreground">
          {receipt.unifiedRamGb !== undefined ? (
            <span>RAM {receipt.unifiedRamGb.toFixed(1)} GB</span>
          ) : null}
          {receipt.tokensPerSecond !== undefined ? (
            <span>{receipt.tokensPerSecond.toFixed(1)} tok/s</span>
          ) : null}
          <span className="ml-auto truncate opacity-70">{receipt.receiptId}</span>
        </div>
      ) : null}
    </div>
  );
});
