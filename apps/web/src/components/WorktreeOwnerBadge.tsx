import type { CoworkAccessTier, CoworkGuestSession } from "@t3tools/contracts";
import {
  isGuestWorktreeBranch,
  normalizeHandle,
  parseGuestBranchOwner,
} from "@t3tools/shared/agentAttribution";
import { BanIcon, ShieldAlertIcon, SnowflakeIcon, UsersIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

export interface WorktreeOwnerBadgeProps {
  /** Active Git branch name (e.g. `cowork/alice/fix-auth` or `main`). */
  readonly branchName?: string | null;
  /** Optional live CoworkGuestSession metadata for this branch/worktree. */
  readonly guestSession?: CoworkGuestSession | null;
  /** When true, displays a subtle `Local` badge for non-guest branches. Defaults to false. */
  readonly showLocal?: boolean;
  /** Optional inline Freeze action for active guest sessions. */
  readonly onFreeze?: ((sessionId: string) => void | Promise<void>) | undefined;
  /** Optional inline Revoke action for non-revoked guest sessions. */
  readonly onRevoke?: ((sessionId: string) => void | Promise<void>) | undefined;
  /** Disables inline Freeze/Revoke controls while a mutation is in flight. */
  readonly busy?: boolean;
  readonly className?: string;
}

function formatOwnerHandle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "@unknown";
  return `@${normalizeHandle(trimmed)}`;
}

function resolveBadgeVariant(
  status: CoworkGuestSession["status"],
  tier: CoworkAccessTier,
): "warning" | "destructive" | "info" | "error" | "secondary" {
  if (status === "revoked") return "error";
  if (status === "frozen") return "info";
  if (tier === "L4") return "destructive";
  if (tier === "L3") return "warning";
  return "secondary";
}

function resolveBadgeLabel(
  status: CoworkGuestSession["status"],
  ownerHandle: string,
  tier: CoworkAccessTier,
): string {
  if (status === "frozen") return `Frozen · ${ownerHandle}`;
  if (status === "revoked") return `Revoked · ${ownerHandle}`;
  return `Guest · ${ownerHandle} · ${tier}`;
}

export const WorktreeOwnerBadge = memo(function WorktreeOwnerBadge({
  branchName,
  guestSession = null,
  showLocal = false,
  onFreeze,
  onRevoke,
  busy = false,
  className,
}: WorktreeOwnerBadgeProps) {
  const trimmedBranch = branchName?.trim() ?? "";
  const branchOwner =
    trimmedBranch && isGuestWorktreeBranch(trimmedBranch)
      ? parseGuestBranchOwner(trimmedBranch)
      : null;

  const isGuest = guestSession !== null || branchOwner !== null;

  if (!isGuest) {
    if (!showLocal) return null;
    return (
      <span
        data-worktree-owner-badge="true"
        data-worktree-owner-kind="local"
        className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
      >
        <Badge variant="secondary" size="sm">
          Local
        </Badge>
      </span>
    );
  }

  const ownerHandle = guestSession
    ? formatOwnerHandle(guestSession.ownerHandle)
    : (branchOwner ?? "@unknown");
  const tier: CoworkAccessTier = guestSession?.accessTier ?? "L3";
  const status: CoworkGuestSession["status"] = guestSession?.status ?? "active";
  const variant = resolveBadgeVariant(status, tier);
  const label = resolveBadgeLabel(status, ownerHandle, tier);

  const canFreeze = Boolean(guestSession && onFreeze && status === "active");
  const canRevoke = Boolean(guestSession && onRevoke && status !== "revoked");

  return (
    <span
      data-worktree-owner-badge="true"
      data-worktree-owner-kind="guest"
      data-worktree-owner-tier={tier}
      data-worktree-owner-status={status}
      className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
    >
      <Badge variant={variant} size="sm">
        {status === "revoked" ? (
          <BanIcon aria-hidden="true" />
        ) : status === "frozen" ? (
          <SnowflakeIcon aria-hidden="true" />
        ) : tier === "L4" ? (
          <ShieldAlertIcon aria-hidden="true" />
        ) : (
          <UsersIcon aria-hidden="true" />
        )}
        <span>{label}</span>
      </Badge>

      {canFreeze && guestSession && onFreeze ? (
        <Button
          type="button"
          size="micro"
          variant="outline"
          disabled={busy}
          data-worktree-owner-freeze={guestSession.sessionId}
          aria-label={`Freeze ${ownerHandle} worktree`}
          onClick={() => {
            void onFreeze(guestSession.sessionId);
          }}
        >
          Freeze
        </Button>
      ) : null}

      {canRevoke && guestSession && onRevoke ? (
        <Button
          type="button"
          size="micro"
          variant="destructive-outline"
          disabled={busy}
          data-worktree-owner-revoke={guestSession.sessionId}
          aria-label={`Revoke ${ownerHandle} worktree`}
          onClick={() => {
            void onRevoke(guestSession.sessionId);
          }}
        >
          Revoke
        </Button>
      ) : null}
    </span>
  );
});
