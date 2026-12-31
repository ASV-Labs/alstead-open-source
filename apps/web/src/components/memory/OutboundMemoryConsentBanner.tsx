import type { MemoryHubConsentDecision, MemoryOutboundConsentRequest } from "@alstead/contracts";
import { GlobeIcon, ShieldAlertIcon, SparklesIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export interface OutboundMemoryConsentBannerProps {
  readonly request: MemoryOutboundConsentRequest | null;
  readonly pending?: boolean;
  readonly errorMessage?: string | null;
  readonly onResolve: (decision: MemoryHubConsentDecision) => void | Promise<void>;
  readonly className?: string;
}

export function OutboundMemoryConsentBanner({
  request,
  pending = false,
  errorMessage = null,
  onResolve,
  className,
}: OutboundMemoryConsentBannerProps) {
  if (request === null) return null;

  const isWebSearch = request.destination === "web_search";

  return (
    <section
      aria-label="Outbound memory consent prompt"
      role="region"
      data-slot="outbound-memory-consent-banner"
      className={cn("rounded-xl border border-warning/40 bg-warning/8 p-4 shadow-xs/5", className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 rounded-lg bg-warning/15 p-1.5 text-warning-foreground">
            {isWebSearch ? (
              <GlobeIcon className="size-4" />
            ) : (
              <ShieldAlertIcon className="size-4" />
            )}
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                Include personal memories in {isWebSearch ? "web search" : request.providerLabel}?
              </h3>
              <Badge variant="outline" size="sm">
                {isWebSearch ? "Web Search" : request.providerLabel}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              The following {request.memorySummaries.length}{" "}
              {request.memorySummaries.length === 1 ? "memory" : "memories"} will be included with{" "}
              <span className="font-medium text-foreground">“{request.queryPreview}”</span>:
            </p>
          </div>
        </div>
      </div>

      <ul className="mt-3 space-y-1.5 rounded-lg border border-border/70 bg-background/70 p-2.5">
        {request.memorySummaries.map((item) => (
          <li key={item.id} className="flex items-start gap-2 text-xs">
            <SparklesIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <span className="font-medium text-foreground">{item.title}</span>{" "}
              <span className="rounded bg-muted px-1 py-0.5 text-3xs uppercase tracking-wide text-muted-foreground">
                {item.category}
              </span>
              <p className="truncate text-muted-foreground">{item.preview}</p>
            </div>
          </li>
        ))}
      </ul>

      {errorMessage ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {errorMessage}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => void onResolve("cancel")}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void onResolve("send_without_memories")}
        >
          Send without memories
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void onResolve("always_allow_provider")}
        >
          Always allow
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={pending}
          onClick={() => void onResolve("send_once")}
        >
          Send once with memories
        </Button>
      </div>
    </section>
  );
}
