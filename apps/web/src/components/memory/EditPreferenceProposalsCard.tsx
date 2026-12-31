import type { EditLearningProposal } from "@alstead/contracts";
import { CheckIcon, SparklesIcon, XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

export interface EditPreferenceProposalsCardProps {
  readonly proposals: ReadonlyArray<EditLearningProposal>;
  readonly resolvingId?: string | null;
  readonly showEmpty?: boolean;
  readonly onResolve: (id: string, decision: "accept" | "dismiss") => void | Promise<void>;
  readonly className?: string;
}

export function EditPreferenceProposalsCard({
  proposals,
  resolvingId = null,
  showEmpty = false,
  onResolve,
  className,
}: EditPreferenceProposalsCardProps) {
  const pending = proposals.filter((proposal) => proposal.status === "pending");

  if (pending.length === 0 && !showEmpty) {
    return null;
  }

  return (
    <section
      aria-label="Edit preference proposals"
      data-slot="edit-preference-proposals-card"
      className={cn("rounded-xl border border-border/80 bg-card/60 p-4 shadow-xs/5", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <SparklesIcon className="size-4 text-primary" />
          <h3 className="text-sm font-semibold text-foreground">Learned from your edits</h3>
        </div>
        <Badge variant="outline" size="sm">
          {pending.length} pending
        </Badge>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        Opt-in suggestions detected when you edit generated drafts or code. Nothing is saved unless
        you accept it.
      </p>

      {pending.length === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-border/70 p-3 text-xs text-muted-foreground">
          No pending edit-learning proposals right now.
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          {pending.map((proposal) => {
            const busy = resolvingId === proposal.id;
            return (
              <article
                key={proposal.id}
                className="rounded-lg border border-border/70 bg-background/70 p-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h4 className="text-xs font-semibold text-foreground">{proposal.title}</h4>
                      <Badge variant="secondary" size="sm">
                        <span className="capitalize">{proposal.category}</span>
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-foreground/90">{proposal.content}</p>
                    <p className="mt-1 text-2xs text-muted-foreground">
                      Evidence: {proposal.evidenceSummary}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onResolve(proposal.id, "dismiss")}
                    >
                      <XIcon className="mr-1 size-3.5" />
                      Dismiss
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      disabled={busy}
                      onClick={() => void onResolve(proposal.id, "accept")}
                    >
                      <CheckIcon className="mr-1 size-3.5" />
                      Accept to Memory
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
