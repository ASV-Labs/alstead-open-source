import type {
  EnvironmentCloudLinkStateResult,
  EnvironmentCloudManagedTunnelConnection,
} from "@t3tools/contracts";

export type UseFromPhoneStatus =
  | { readonly kind: "checking" }
  /** Off; `reason` says why when the relay turned it off rather than the user. */
  | { readonly kind: "off"; readonly reason?: string }
  /** Linking this computer, or its tunnel is not connected yet or again. */
  | { readonly kind: "connecting"; readonly phase: "linking" | "starting" | "reconnecting" }
  | { readonly kind: "reachable" }
  /** On and still linked, but the owner's plan doesn't include it right now. */
  | { readonly kind: "paused"; readonly reason: string }
  /** On, but the environment server is too old to say whether its tunnel is up. */
  | { readonly kind: "on" }
  | { readonly kind: "problem"; readonly reason: string };

export interface UseFromPhoneStatusInput {
  /** The link state has been read at least once. */
  readonly loaded: boolean;
  /** This computer is linked through the relay with a managed tunnel. */
  readonly linkedForPhone: boolean;
  /** The tunnel's live state; undefined from servers that predate reporting it. */
  readonly tunnel: EnvironmentCloudManagedTunnelConnection | undefined;
  /** The toggle is being turned on right now. */
  readonly turningOn: boolean;
  /** Why the last change failed, if it did. */
  readonly operationError: string | null;
  /** Why the link state could not be read, if it could not. */
  readonly readError: string | null;
  /** Why the server is no longer linked when the relay removed the link, from link state. */
  readonly unlinkedReason?: string | undefined;
  /** Why the relay refuses the link it kept, from link state. */
  readonly linkRefusal?: EnvironmentCloudLinkStateResult["linkRefusal"];
}

/**
 * What Use from your phone shows next to its toggle. "Reachable" only while the server reports
 * its tunnel holds a registered edge connection; being linked is not enough.
 */
export function resolveUseFromPhoneStatus(input: UseFromPhoneStatusInput): UseFromPhoneStatus {
  if (input.turningOn) return { kind: "connecting", phase: "linking" };
  if (input.operationError) return { kind: "problem", reason: input.operationError };
  if (input.readError) {
    return {
      kind: "problem",
      reason: `Could not check whether your phone can reach this computer. ${input.readError}`,
    };
  }
  if (!input.loaded) return { kind: "checking" };
  if (!input.linkedForPhone) {
    return input.unlinkedReason ? { kind: "off", reason: input.unlinkedReason } : { kind: "off" };
  }
  if (input.linkRefusal?.kind === "allowance_denied") {
    return { kind: "paused", reason: input.linkRefusal.reason };
  }
  // A rejected proof (this computer's clock) or a refusal from a newer server. A tunnel that
  // is connected right now still is, so only claim a problem while it isn't.
  if (input.linkRefusal && input.tunnel?.state !== "connected") {
    return { kind: "problem", reason: input.linkRefusal.reason };
  }
  switch (input.tunnel?.state) {
    case undefined:
      return { kind: "on" };
    case "connected":
      return { kind: "reachable" };
    case "starting":
    case "reconnecting":
      return { kind: "connecting", phase: input.tunnel.state };
    case "failed":
      return {
        kind: "problem",
        reason: input.tunnel.reason ?? "The connection for your phone isn't working.",
      };
    default:
      // A state from a newer server. Only "connected" may claim reachable.
      return { kind: "connecting", phase: "starting" };
  }
}

export function phoneAccessStatusLabel(status: UseFromPhoneStatus): string {
  switch (status.kind) {
    case "checking":
      return "Checking…";
    case "off":
      return "Off";
    case "connecting":
      return "Connecting…";
    case "reachable":
      return "Reachable from your phone";
    case "paused":
      return "Paused";
    case "on":
      return "On";
    case "problem":
      return `Problem: ${status.reason}`;
  }
}

/**
 * Whether the desktop app should treat Use from your phone as on, for keep-awake. Follows the
 * link the user asked for, never the tunnel's health: a tunnel that blips is still wanted, and
 * letting the computer sleep then would stop it from coming back. Null while the state is unread.
 */
export function phoneAccessLinkIntent(
  linkState: EnvironmentCloudLinkStateResult | null,
): boolean | null {
  if (linkState === null) return null;
  // The relay keeps the link but won't let the phone use it until the plan does: no reason to
  // keep the computer awake for it.
  if (linkState.linkRefusal?.kind === "allowance_denied") return false;
  // Older servers predate managedTunnelActive; for them a link always carried a tunnel.
  return linkState.managedTunnelActive ?? linkState.linked;
}

/** How often to re-read the link state while Use from your phone is on screen. */
export const USE_FROM_PHONE_REFRESH_MS = 10_000;
/**
 * How often the desktop's keep-awake coordinator re-reads the link state, so a change made on
 * another device (turning Use from your phone off) releases the hold without a reload.
 */
export const PHONE_ACCESS_COORDINATOR_REFRESH_MS = 60_000;

export interface KeepAwakeNoteInput {
  /** The desktop app reported what it is doing; absent on older desktop builds. */
  readonly state: { readonly onAC: boolean; readonly holding: boolean } | null;
  readonly keepAwake: boolean;
  readonly computerNoun: string;
}

/** One line under the keep-awake toggle saying what is happening right now. */
export function keepAwakeNote(input: KeepAwakeNoteInput): string | null {
  if (!input.keepAwake || input.state === null) return null;
  if (input.state.holding) return `Keeping this ${input.computerNoun} awake now.`;
  if (!input.state.onAC) {
    return `On battery, so this ${input.computerNoun} can sleep. It stays awake again once it is plugged in.`;
  }
  return null;
}
