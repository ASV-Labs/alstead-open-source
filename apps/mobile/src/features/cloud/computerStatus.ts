import type { Discovery } from "@t3tools/client-runtime/relay";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";

/**
 * How long after the relay last reached a computer it still reads as asleep
 * rather than offline. A laptop closed over a long weekend is asleep; one gone
 * for weeks is offline.
 */
export const ASLEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** What the signed-in computer list says about one computer on the account. */
export type ComputerStatus =
  | { readonly kind: "checking" }
  | { readonly kind: "online" }
  /** Linked, unreachable now, and reached recently: it comes back on its own. */
  | { readonly kind: "asleep"; readonly lastSeenAt: Date }
  /** Unreachable with no recent contact, or for a reason the relay named. */
  | { readonly kind: "offline"; readonly reason: string | null }
  /** The relay could not tell us (signed-out token, relay error and the like). */
  | { readonly kind: "unknown"; readonly error: string | null };

export function relayComputerStatus(input: {
  readonly availability: Discovery.RelayEnvironmentAvailability;
  readonly status: RelayEnvironmentStatusResponse | null;
  /** `lastSeenAt` from the relay's computer list; absent from older relays. */
  readonly lastSeenAt: string | undefined;
  /** The relay's reason text for an offline status, when it gave one. */
  readonly offlineReason: string | null;
  readonly error: string | null;
  readonly nowMs: number;
}): ComputerStatus {
  switch (input.availability) {
    case "checking":
      return { kind: "checking" };
    case "online":
      return { kind: "online" };
    case "error":
      return { kind: "unknown", error: input.error };
    case "offline": {
      // A named reason (the relay released an old build's tunnel) needs the
      // user to act on that computer, so it is not "asleep".
      if (input.offlineReason !== null) {
        return { kind: "offline", reason: input.offlineReason };
      }
      const lastSeenMs = input.lastSeenAt === undefined ? Number.NaN : Date.parse(input.lastSeenAt);
      if (Number.isFinite(lastSeenMs) && input.nowMs - lastSeenMs <= ASLEEP_WINDOW_MS) {
        return { kind: "asleep", lastSeenAt: new Date(lastSeenMs) };
      }
      return { kind: "offline", reason: null };
    }
  }
}

const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const dateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "4:12 PM", "yesterday at 4:12 PM", "Monday at 4:12 PM" or "Nov 2 at 4:12 PM". */
export function formatLastSeen(lastSeenAt: Date, nowMs: number): string {
  const time = timeFormatter.format(lastSeenAt);
  const days = Math.round((startOfDay(nowMs) - startOfDay(lastSeenAt.getTime())) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `yesterday at ${time}`;
  if (days < 7) return `${weekdayFormatter.format(lastSeenAt)} at ${time}`;
  return `${dateFormatter.format(lastSeenAt)} at ${time}`;
}

/** The one-line status under a computer's name in the signed-in list. */
export function computerStatusText(status: ComputerStatus, nowMs: number): string {
  switch (status.kind) {
    case "checking":
      return "Checking…";
    case "online":
      return "Online";
    case "asleep":
      return `Asleep · last seen ${formatLastSeen(status.lastSeenAt, nowMs)}`;
    case "offline":
      return status.reason ?? "Offline";
    case "unknown":
      return status.error ?? "Status unknown";
  }
}
