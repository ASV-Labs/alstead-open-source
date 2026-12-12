import type {
  ThreadRecovery,
  ThreadRecoveryPresentation,
} from "@t3tools/client-runtime/state/threadRecovery";
import { CircleAlertIcon } from "lucide-react";
import { useId, useState, type ReactElement } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * Composer banner for a failed run the user can recover. Interrupted and
 * usage-limited runs have their own surfaces, so callers pass only other
 * failures here. The stack's alert role announces it once per run id.
 */
export function threadRecoveryBannerItem(input: {
  readonly recovery: ThreadRecovery;
  readonly presentation: ThreadRecoveryPresentation;
  readonly details: string;
  readonly actions: ReactElement<ThreadRecoveryActionsProps>;
  readonly onDismiss: () => void;
}): ComposerBannerStackItem {
  const { recovery, presentation } = input;
  return {
    id: `thread-recovery:${recovery.runId}`,
    variant: recovery.primaryAction === "open_provider_setup" ? "warning" : "error",
    priority: "urgent",
    icon: <CircleAlertIcon />,
    title: presentation.title,
    description:
      recovery.kind === "resend"
        ? "Your message didn't reach the agent."
        : "The agent stopped before finishing.",
    actions: input.actions,
    children: <RecoveryDetails details={input.details} />,
    dismissLabel: "Dismiss failed turn notice",
    onDismiss: input.onDismiss,
  };
}

/** The full failure text, behind a disclosure so it is reachable by keyboard and touch. */
function RecoveryDetails({ details }: { readonly details: string }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="xs"
        variant="ghost"
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Hide details" : "Show details"}
      </Button>
      {expanded ? (
        <pre id={detailsId} className="whitespace-pre-wrap break-words font-sans text-xs">
          {details}
        </pre>
      ) : null}
    </div>
  );
}

export type ThreadRecoveryActionsProps = {
  readonly recovery: ThreadRecovery;
  readonly presentation: ThreadRecoveryPresentation;
  readonly providerLabel: string;
  readonly details: string;
  readonly pending: boolean;
  /** Why the recovery cannot run right now, such as a disconnected environment. */
  readonly disabledReason: string | null;
  readonly onRecover: () => void;
  readonly onOpenProviderSetup: () => void;
};

/** One primary action: provider setup for sign-in failures, otherwise resume or retry. */
export function ThreadRecoveryActions({
  recovery,
  presentation,
  providerLabel,
  details,
  pending,
  disabledReason,
  onRecover,
  onOpenProviderSetup,
}: ThreadRecoveryActionsProps) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "failure details" });
  const setupFirst = recovery.primaryAction === "open_provider_setup";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {setupFirst ? (
        <Button size="xs" onClick={onOpenProviderSetup}>
          Open {providerLabel} setup
        </Button>
      ) : null}
      <Button
        size="xs"
        variant={setupFirst ? "ghost" : "default"}
        disabled={pending || disabledReason !== null}
        aria-label={`${presentation.actionLabel} with ${providerLabel}`}
        aria-busy={pending}
        title={disabledReason ?? undefined}
        onClick={onRecover}
      >
        {pending ? presentation.pendingLabel : presentation.actionLabel}
      </Button>
      <Button size="xs" variant="ghost" onClick={() => copyToClipboard(details, undefined)}>
        {isCopied ? "Copied" : "Copy details"}
      </Button>
      {disabledReason !== null ? (
        <span className="text-xs text-muted-foreground">{disabledReason}</span>
      ) : null}
    </div>
  );
}
