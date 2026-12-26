import type { HaloStatus } from "@alstead/contracts";
import type { SVGProps } from "react";

import { cn } from "../../lib/utils";

export interface HaloIconProps extends SVGProps<SVGSVGElement> {
  readonly strokeWidth?: number;
}

/**
 * HALO (High Altitude Low Opening) emblem — a sleek parachute canopy /
 * orbital halo ring descending onto a precision drop reticle. Matches Lucide's
 * 24x24 optical grid and stroke conventions so it sits natively in the sidebar
 * footer alongside Settings, Live agents, Board, and Usage.
 */
export function HaloIcon({
  className,
  strokeWidth = 1.75,
  "aria-hidden": ariaHidden = true,
  ...props
}: HaloIconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={ariaHidden}
      className={cn("size-4 shrink-0", className)}
      {...props}
    >
      {/* Orbital canopy dome */}
      <path d="M4 11a8 8 0 0 1 16 0" />
      {/* Halo horizon rim */}
      <path d="M4 11c2.4 1.4 5.1 2.1 8 2.1s5.6-.7 8-2.1" />
      {/* Shroud lines converging onto drop reticle */}
      <path d="M5.75 11.9 10.35 16.5" />
      <path d="M18.25 11.9 13.65 16.5" />
      <path d="M12 13.1v2.65" />
      {/* Precision drop crosshair reticle */}
      <circle cx="12" cy="18" r="2.25" />
      <path d="M8.5 18h1.25" />
      <path d="M14.25 18h1.25" />
      <path d="M12 20.25V21.5" />
    </svg>
  );
}

export type HaloStatusIndicatorTone = "none" | "emerald" | "amber" | "red";

export function getHaloStatusIndicatorTone(input: {
  readonly status: HaloStatus;
  readonly armed: boolean;
  readonly pendingApprovalsCount: number;
}): { readonly tone: HaloStatusIndicatorTone; readonly pulse: boolean } {
  if (input.pendingApprovalsCount > 0 || input.status === "awaiting_approval") {
    return { tone: "amber", pulse: true };
  }
  if (input.status === "error") {
    return { tone: "red", pulse: false };
  }
  if (input.status === "user_takeover") {
    return { tone: "amber", pulse: false };
  }
  if (input.status === "acting") {
    return { tone: "emerald", pulse: true };
  }
  if (input.armed || input.status === "armed") {
    return { tone: "emerald", pulse: false };
  }
  return { tone: "none", pulse: false };
}

const DOT_TONE_CLASS: Record<Exclude<HaloStatusIndicatorTone, "none">, string> = {
  emerald: "bg-success",
  amber: "bg-warning",
  red: "bg-destructive",
};

/**
 * Compact status indicator dot for the HALO sidebar icon and control center
 * badges. Always decorative (`aria-hidden`) — callers expose status text via
 * `aria-label` or visible badge copy.
 */
export function HaloStatusDot({
  status,
  armed,
  pendingApprovalsCount = 0,
  showWhenDisarmed = false,
  className,
}: {
  readonly status: HaloStatus;
  readonly armed: boolean;
  readonly pendingApprovalsCount?: number;
  readonly showWhenDisarmed?: boolean;
  readonly className?: string;
}) {
  const { tone, pulse } = getHaloStatusIndicatorTone({
    status,
    armed,
    pendingApprovalsCount,
  });

  if (tone === "none") {
    if (!showWhenDisarmed) return null;
    return (
      <span
        aria-hidden="true"
        data-halo-dot="disarmed"
        className={cn(
          "inline-block size-2 shrink-0 rounded-full bg-muted-foreground/45",
          className,
        )}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      data-halo-dot={tone}
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        DOT_TONE_CLASS[tone],
        pulse && "motion-safe:animate-pulse",
        className,
      )}
    />
  );
}
