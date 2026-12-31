import type { CompareSessionState, CompareTurnResponse } from "@alstead/contracts";
import {
  CheckCircle2Icon,
  Columns3Icon,
  Loader2Icon,
  SendIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

function formatLatency(latencyMs: number | undefined): string | null {
  if (latencyMs === undefined || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return null;
  }
  return latencyMs >= 1_000 ? `${(latencyMs / 1_000).toFixed(1)}s` : `${Math.round(latencyMs)} ms`;
}

function formatTokPerSec(tokensPerSecond: number | undefined): string | null {
  if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return null;
  }
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

function formatCost(costUsd: number | undefined): string | null {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd < 0) {
    return null;
  }
  if (costUsd === 0) return "$0.00";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

function columnGridClass(targetCount: number): string {
  if (targetCount >= 4) {
    return "grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4";
  }
  if (targetCount === 3) {
    return "grid grid-cols-1 gap-3 lg:grid-cols-3";
  }
  return "grid grid-cols-1 gap-3 md:grid-cols-2";
}

export interface InlineComparePanelProps {
  readonly session: CompareSessionState;
  readonly followUpInFlight?: boolean;
  readonly selectingWinnerKey?: string | null;
  readonly onSendFollowUp?: (prompt: string) => void | Promise<void>;
  readonly onSelectWinner: (targetKey: string) => void | Promise<void>;
  readonly onDismiss?: () => void;
  readonly renderContent?: (content: string, response: CompareTurnResponse) => ReactNode;
}

export function InlineComparePanel(props: InlineComparePanelProps) {
  const { session } = props;
  const [followUpDraft, setFollowUpDraft] = useState("");
  const isCollapsed = session.collapsedThreadId !== null || session.winnerTargetKey !== null;
  const hasStreaming = session.rounds.some((round) =>
    round.responses.some((response) => response.status === "streaming"),
  );

  const handleSubmitFollowUp = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = followUpDraft.trim();
    if (!trimmed || !props.onSendFollowUp || isCollapsed || props.followUpInFlight) {
      return;
    }
    setFollowUpDraft("");
    void props.onSendFollowUp(trimmed);
  };

  return (
    <section
      aria-label="Inline model comparison"
      data-compare-session-id={session.compareId}
      className="flex flex-col gap-3 rounded-2xl border border-border/80 bg-card/60 p-4 shadow-xs"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <Columns3Icon className="size-4 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold">Compare Models</h2>
          <Badge variant="secondary" size="sm">
            {session.targets.length} models
          </Badge>
          {isCollapsed ? (
            <Badge variant="success" size="sm">
              <CheckCircle2Icon aria-hidden />
              Winner selected
            </Badge>
          ) : hasStreaming ? (
            <Badge variant="info" size="sm">
              <Loader2Icon className="animate-spin" aria-hidden />
              Streaming
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span data-compare-followup-status="true">
            {isCollapsed
              ? "Comparison collapsed to winning thread"
              : props.followUpInFlight
                ? "Broadcasting follow-up to all targets..."
                : `Follow-ups broadcast to all ${session.targets.length} active models`}
          </span>
          {props.onDismiss ? (
            <Button size="xs" variant="ghost" onClick={props.onDismiss}>
              Close
            </Button>
          ) : null}
        </div>
      </header>

      <div className="flex flex-col gap-4">
        {session.rounds.map((round, roundIndex) => {
          const isLatestRound = roundIndex === session.rounds.length - 1;
          return (
            <div key={round.roundId} className="flex flex-col gap-2.5">
              <div className="flex items-baseline gap-2 rounded-lg bg-muted/50 px-3 py-2 text-xs">
                <span className="shrink-0 font-semibold text-muted-foreground">
                  Round {roundIndex + 1}
                </span>
                <p className="min-w-0 flex-1 font-medium text-foreground">{round.prompt}</p>
              </div>

              <div className={columnGridClass(round.responses.length)}>
                {round.responses.map((response) => {
                  const isWinner = session.winnerTargetKey === response.targetKey;
                  const tokPerSec = formatTokPerSec(response.tokensPerSecond);
                  const latency = formatLatency(response.latencyMs);
                  const cost = formatCost(response.costUsd);
                  const displayTitle = response.target.displayName ?? response.target.model;

                  return (
                    <article
                      key={response.targetKey}
                      data-compare-target={response.targetKey}
                      className={cn(
                        "flex min-w-0 flex-col justify-between rounded-xl border bg-background p-3",
                        isWinner ? "border-primary ring-1 ring-primary/30" : "border-border/70",
                      )}
                    >
                      <div className="flex flex-col gap-2">
                        <div className="flex items-start justify-between gap-2 border-b border-border/50 pb-2">
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-foreground">
                              {displayTitle}
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {response.target.model}
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                            {response.status === "streaming" ? (
                              <Badge variant="info" size="sm">
                                Streaming
                              </Badge>
                            ) : response.status === "error" ? (
                              <Badge variant="error" size="sm">
                                Error
                              </Badge>
                            ) : (
                              <Badge variant="success" size="sm">
                                Done
                              </Badge>
                            )}
                          </div>
                        </div>

                        {(tokPerSec || latency || cost) !== null ? (
                          <div
                            className="flex flex-wrap items-center gap-1"
                            data-compare-metrics={response.targetKey}
                          >
                            {tokPerSec ? (
                              <Badge variant="outline" size="sm">
                                {tokPerSec}
                              </Badge>
                            ) : null}
                            {latency ? (
                              <Badge variant="outline" size="sm">
                                {latency}
                              </Badge>
                            ) : null}
                            {cost ? (
                              <Badge variant="outline" size="sm">
                                {cost}
                              </Badge>
                            ) : null}
                          </div>
                        ) : null}

                        {response.status === "error" ? (
                          <Alert variant="error">
                            <TriangleAlertIcon aria-hidden />
                            <AlertDescription>
                              {response.error ?? "Model failed to respond."}
                            </AlertDescription>
                          </Alert>
                        ) : response.content.length > 0 ? (
                          <div className="min-h-16 max-h-96 overflow-y-auto text-sm leading-relaxed text-foreground">
                            {props.renderContent ? (
                              props.renderContent(response.content, response)
                            ) : (
                              <div className="whitespace-pre-wrap wrap-anywhere">
                                {response.content}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="flex min-h-16 items-center gap-2 text-xs text-muted-foreground">
                            <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
                            <span>Waiting for response…</span>
                          </div>
                        )}
                      </div>

                      {isLatestRound ? (
                        <div className="mt-3 flex items-center justify-end border-t border-border/50 pt-2">
                          <Button
                            size="xs"
                            variant={isWinner ? "default" : "outline"}
                            disabled={
                              isCollapsed ||
                              (props.selectingWinnerKey !== undefined &&
                                props.selectingWinnerKey !== null)
                            }
                            onClick={() => {
                              void props.onSelectWinner(response.targetKey);
                            }}
                          >
                            <SparklesIcon aria-hidden />
                            {isWinner ? "Selected winner" : "Continue with this model"}
                          </Button>
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {props.onSendFollowUp && !isCollapsed ? (
        <form onSubmit={handleSubmitFollowUp} className="flex items-center gap-2 pt-1">
          <Input
            size="sm"
            value={followUpDraft}
            onChange={(event) => setFollowUpDraft(event.target.value)}
            placeholder={`Broadcast a follow-up to all ${session.targets.length} models…`}
            disabled={props.followUpInFlight}
            aria-label="Broadcast follow-up prompt"
          />
          <Button
            size="sm"
            type="submit"
            disabled={props.followUpInFlight || followUpDraft.trim().length === 0}
          >
            <SendIcon aria-hidden />
            Broadcast
          </Button>
        </form>
      ) : null}
    </section>
  );
}
