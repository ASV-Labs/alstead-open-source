"use client";

import { AlertTriangle, ChevronDown, ChevronUp, Sparkles, X } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import {
  type PreviewErrorEntry,
  redactPreviewErrorText,
  redactPreviewUrl,
  truncateStackTrace,
} from "./PreviewErrorCollector";

export interface PreviewErrorBannerProps {
  readonly errors: ReadonlyArray<PreviewErrorEntry>;
  readonly onFixWithAgent: (errors: ReadonlyArray<PreviewErrorEntry>) => void;
  readonly onDismiss: () => void;
  readonly fixDisabled?: boolean | undefined;
  readonly className?: string | undefined;
}

const KIND_LABELS: Record<PreviewErrorEntry["kind"], string> = {
  runtime: "Runtime",
  "console-error": "Console",
  "unhandled-rejection": "Rejection",
  network: "Network",
};

function formatErrorLocation(entry: PreviewErrorEntry): string | null {
  if (!entry.sourceUrl) return null;
  const safeUrl = redactPreviewUrl(entry.sourceUrl);
  if (entry.line !== undefined) {
    return entry.column !== undefined
      ? `${safeUrl}:${entry.line}:${entry.column}`
      : `${safeUrl}:${entry.line}`;
  }
  return safeUrl;
}

export function PreviewErrorBanner({
  errors,
  onFixWithAgent,
  onDismiss,
  fixDisabled = false,
  className,
}: PreviewErrorBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  if (errors.length === 0) return null;

  const latest = errors[errors.length - 1]!;
  const totalOccurrences = errors.reduce((sum, entry) => sum + entry.count, 0);
  const countLabel = errors.length === 1 ? "1 error" : `${errors.length} errors`;
  const latestSnippet = redactPreviewErrorText(latest.message).replace(/\s+/g, " ").trim();
  const orderedErrors = [...errors].reverse();

  return (
    <section
      aria-label="Preview runtime errors"
      data-preview-error-banner=""
      className={cn(
        "shrink-0 border-b border-error/35 bg-card text-card-foreground shadow-xs",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
        <span
          role="status"
          aria-live="polite"
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-error/35 bg-error-surface px-2 py-0.5 text-2xs font-medium text-error-foreground tabular-nums"
        >
          <AlertTriangle className="size-3 shrink-0 text-error-foreground" aria-hidden="true" />
          <span>{countLabel}</span>
          {totalOccurrences > errors.length ? (
            <span className="text-error-foreground/80">({totalOccurrences}×)</span>
          ) : null}
        </span>

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={detailsId}
                onClick={() => setExpanded((prev) => !prev)}
                data-preview-error-toggle=""
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="truncate font-mono text-xs text-foreground">{latestSnippet}</span>
                {expanded ? (
                  <ChevronUp
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : (
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
              </button>
            }
          />
          <TooltipPopup>
            {expanded ? "Hide error details" : "Show error details and stack trace"}
          </TooltipPopup>
        </Tooltip>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={fixDisabled}
            onClick={() => onFixWithAgent(errors)}
            data-preview-fix-with-agent=""
            className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-error-surface px-2 py-1 text-xs font-medium text-error-foreground transition-colors hover:bg-error/20 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Sparkles className="size-3 shrink-0 text-warning-foreground" aria-hidden="true" />
            <span>Fix with Agent</span>
          </button>
          <button
            type="button"
            onClick={onDismiss}
            data-preview-dismiss-errors=""
            aria-label="Dismiss preview errors"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <X className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Dismiss</span>
          </button>
        </div>
      </div>

      {expanded ? (
        <div
          id={detailsId}
          data-preview-error-details=""
          className="max-h-52 space-y-2 overflow-y-auto border-t border-error/20 bg-muted/60 px-2.5 py-2"
        >
          {orderedErrors.map((entry) => {
            const location = formatErrorLocation(entry);
            const safeMessage = redactPreviewErrorText(entry.message);
            const safeStack = entry.stack
              ? truncateStackTrace(redactPreviewErrorText(entry.stack))
              : null;

            return (
              <div
                key={entry.id}
                className="rounded-md border border-error/20 bg-card/95 px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-2xs">
                  <span className="rounded bg-error-surface px-1.5 py-0.5 font-medium text-error-foreground">
                    {KIND_LABELS[entry.kind]}
                  </span>
                  {entry.count > 1 ? (
                    <span className="rounded bg-warning-surface px-1.5 py-0.5 font-mono text-warning-foreground tabular-nums">
                      ×{entry.count}
                    </span>
                  ) : null}
                  {location ? (
                    <span className="truncate font-mono text-muted-foreground">{location}</span>
                  ) : null}
                </div>
                <p className="mt-1 break-words font-mono text-xs text-error-foreground">
                  {safeMessage}
                </p>
                {safeStack ? (
                  <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-code p-2 font-mono text-2xs leading-relaxed text-code-foreground">
                    {safeStack}
                  </pre>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
