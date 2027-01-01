import type { SwarmAgentOutput, SwarmRunRecord } from "@alstead/contracts";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  GitCompareArrowsIcon,
  Loader2Icon,
  LockIcon,
  OctagonXIcon,
  SparklesIcon,
  StopCircleIcon,
  WrenchIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export interface SwarmExecutionViewProps {
  readonly run: SwarmRunRecord;
  readonly cancelling?: boolean;
  readonly environmentLabels?: ReadonlyMap<string, string>;
  readonly onCancel?: (runId: string) => void | Promise<void>;
  readonly onDismiss?: () => void;
  readonly renderMarkdown?: (text: string) => ReactNode;
}

function statusMeta(status: SwarmRunRecord["status"]): {
  readonly label: string;
  readonly variant: "info" | "success" | "error" | "warning" | "secondary";
  readonly active: boolean;
} {
  switch (status) {
    case "running":
      return { label: "Drafting", variant: "info", active: true };
    case "reviewing":
      return { label: "Cross-reviewing", variant: "info", active: true };
    case "synthesizing":
      return { label: "Synthesizing", variant: "info", active: true };
    case "completed":
      return { label: "Completed", variant: "success", active: false };
    case "failed":
      return { label: "Failed", variant: "error", active: false };
    case "cancelled":
      return { label: "Cancelled", variant: "warning", active: false };
  }
}

function agentStatusBadge(status: SwarmAgentOutput["status"]): {
  readonly label: string;
  readonly variant: "info" | "success" | "error" | "warning" | "secondary";
} {
  switch (status) {
    case "queued":
      return { label: "Queued", variant: "secondary" };
    case "running":
      return { label: "Running", variant: "info" };
    case "completed":
      return { label: "Done", variant: "success" };
    case "failed":
      return { label: "Failed", variant: "error" };
    case "cancelled":
      return { label: "Cancelled", variant: "warning" };
  }
}

function formatLatency(latencyMs: number | undefined): string | null {
  if (latencyMs === undefined || !Number.isFinite(latencyMs) || latencyMs < 0) return null;
  return latencyMs >= 1_000 ? `${(latencyMs / 1_000).toFixed(1)}s` : `${Math.round(latencyMs)} ms`;
}

export function SwarmExecutionView(props: SwarmExecutionViewProps) {
  const { run } = props;
  const meta = statusMeta(run.status);

  return (
    <section
      aria-label="Swarm execution"
      data-swarm-run-id={run.runId}
      className="flex flex-col gap-4 rounded-2xl border border-border/80 bg-card/60 p-4 shadow-xs"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <GitCompareArrowsIcon className="size-4 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold">
            Swarm · {run.pattern === "review" ? "Review" : "Compare"}
          </h2>
          <Badge variant={meta.variant} size="sm">
            {meta.active ? <Loader2Icon className="animate-spin" aria-hidden /> : null}
            {meta.label}
          </Badge>
          <Badge variant="outline" size="sm">
            {run.contextPolicy === "isolated" ? (
              <>
                <LockIcon aria-hidden />
                Isolated / Prompt-only
              </>
            ) : (
              <>
                <WrenchIcon aria-hidden />
                Tool-Enabled Research
              </>
            )}
          </Badge>
        </div>

        <div className="flex items-center gap-2">
          {meta.active && props.onCancel ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={props.cancelling}
              onClick={() => {
                void props.onCancel?.(run.runId);
              }}
            >
              <StopCircleIcon aria-hidden />
              {props.cancelling ? "Cancelling…" : "Cancel run"}
            </Button>
          ) : null}
          {!meta.active && props.onDismiss ? (
            <Button size="xs" variant="ghost" onClick={props.onDismiss}>
              Dismiss
            </Button>
          ) : null}
        </div>
      </header>

      <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs">
        <span className="font-semibold text-muted-foreground">Prompt: </span>
        <span className="text-foreground">{run.prompt}</span>
      </div>

      {run.unresolvedDisagreements.length > 0 ? (
        <Alert variant="warning" data-swarm-disagreements="true">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>Unresolved Disagreements ({run.unresolvedDisagreements.length})</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              {run.unresolvedDisagreements.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {run.synthesizedAnswer !== null ? (
        <div
          data-swarm-synthesized-answer="true"
          className="flex flex-col gap-2 rounded-xl border border-primary/40 bg-background p-4"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
            <SparklesIcon className="size-3.5" aria-hidden />
            <span>Synthesized Answer</span>
          </div>
          <div className="text-sm leading-relaxed text-foreground">
            {props.renderMarkdown ? (
              props.renderMarkdown(run.synthesizedAnswer)
            ) : (
              <div className="whitespace-pre-wrap wrap-anywhere">{run.synthesizedAnswer}</div>
            )}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>Agent Drafts &amp; Cross-Review ({run.agentOutputs.length})</span>
        </div>

        <div
          className={cn(
            "grid grid-cols-1 gap-3",
            run.agentOutputs.length >= 3 ? "lg:grid-cols-3" : "md:grid-cols-2",
          )}
        >
          {run.agentOutputs.map((output) => {
            const badge = agentStatusBadge(output.status);
            const latency = formatLatency(output.latencyMs);
            return (
              <article
                key={output.slotId}
                data-swarm-agent-output={output.slotId}
                className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-background p-3"
              >
                <div className="flex items-start justify-between gap-2 border-b border-border/50 pb-2">
                  <div className="min-w-0">
                    <h3 className="truncate text-xs font-semibold text-foreground">
                      {output.roleName}
                    </h3>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
                      <span className="truncate">{output.model}</span>
                      <span>·</span>
                      <span className="truncate">
                        {props.environmentLabels?.get(output.environmentId) ?? output.environmentId}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {latency ? (
                      <Badge variant="outline" size="sm">
                        {latency}
                      </Badge>
                    ) : null}
                    <Badge variant={badge.variant} size="sm">
                      {output.status === "completed" ? (
                        <CheckCircle2Icon aria-hidden />
                      ) : output.status === "failed" ? (
                        <OctagonXIcon aria-hidden />
                      ) : null}
                      {badge.label}
                    </Badge>
                  </div>
                </div>

                {output.status === "failed" ? (
                  <Alert variant="error">
                    <AlertDescription>{output.error ?? "Agent failed."}</AlertDescription>
                  </Alert>
                ) : output.draftText.length > 0 ? (
                  <div className="max-h-72 overflow-y-auto text-xs leading-relaxed text-foreground">
                    {props.renderMarkdown ? (
                      props.renderMarkdown(output.draftText)
                    ) : (
                      <div className="whitespace-pre-wrap wrap-anywhere">{output.draftText}</div>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    {output.status === "running" ? (
                      <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
                    ) : null}
                    <span>
                      {output.status === "cancelled"
                        ? "Cancelled before completing."
                        : "Waiting for draft…"}
                    </span>
                  </div>
                )}

                {output.disagreements && output.disagreements.length > 0 ? (
                  <div className="flex flex-col gap-1 rounded-lg border border-warning/30 bg-warning/5 p-2 text-2xs">
                    <span className="font-semibold text-warning-foreground">
                      Flagged disagreements
                    </span>
                    <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                      {output.disagreements.map((flag) => (
                        <li key={flag}>{flag}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {output.reviewNotes ? (
                  <details className="rounded-lg bg-muted/40 px-2.5 py-1.5 text-2xs">
                    <summary className="cursor-pointer font-medium text-muted-foreground">
                      Cross-review notes
                    </summary>
                    <p className="mt-1.5 whitespace-pre-wrap text-foreground">
                      {output.reviewNotes}
                    </p>
                  </details>
                ) : null}
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
