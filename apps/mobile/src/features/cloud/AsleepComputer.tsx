import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { relayComputerStatusFor } from "./cloudEnvironmentPresentation";
import { formatLastSeen, type ComputerStatus } from "./computerStatus";

/**
 * While an asleep computer's screen is open, try to reconnect this often. The
 * connection supervisor's own backoff grows to five minutes; a person looking
 * at "asleep" wants the computer back within seconds of it waking.
 */
export const ASLEEP_RECONNECT_INTERVAL_MS = 30_000;

/**
 * The time the component mounted. Status labels such as "last seen yesterday"
 * and the asleep window only need to be as fresh as the screen showing them.
 */
export function useMountTimeMs(): number {
  const [nowMs] = useState(Date.now);
  return nowMs;
}

function sameStatus(a: ComputerStatus, b: ComputerStatus): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "asleep" && b.kind === "asleep") {
    return a.lastSeenAt.getTime() === b.lastSeenAt.getTime();
  }
  return true;
}

/**
 * The account's view of one computer, or null when the signed-in account's
 * relay list does not include it. Discovery empties and re-checks its list on
 * every refresh, so the last settled answer is held until a new one arrives
 * instead of flashing back to "checking".
 */
export function useRelayComputerStatus(environmentId: EnvironmentId | null): ComputerStatus | null {
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const nowMs = useMountTimeMs();
  const entry = environmentId === null ? undefined : discovery.environments.get(environmentId);
  const current =
    entry === undefined
      ? null
      : relayComputerStatusFor({
          availability: entry.availability,
          status: Option.getOrNull(entry.status),
          lastSeenAt: entry.environment.lastSeenAt,
          statusError: Option.getOrNull(entry.error)?.message ?? null,
          nowMs,
        });
  const settled = current !== null && current.kind !== "checking" ? current : null;
  const [held, setHeld] = useState<{
    readonly environmentId: EnvironmentId;
    readonly status: ComputerStatus;
  } | null>(null);
  if (
    settled !== null &&
    environmentId !== null &&
    (held === null || held.environmentId !== environmentId || !sameStatus(held.status, settled))
  ) {
    setHeld({ environmentId, status: settled });
  }
  if (settled !== null) return settled;
  if (held !== null && held.environmentId === environmentId && discovery.refreshing) {
    return held.status;
  }
  return current;
}

/**
 * When a computer this device is trying to reach is asleep, returns when the
 * relay last saw it; null otherwise. While asleep and saved on this device, it
 * retries the connection every 30 seconds so the screen comes back by itself.
 * If the account's list still says "online" for a computer this device cannot
 * reach, it refreshes the list once to find out whether it went to sleep.
 */
export function useAsleepComputer(input: {
  readonly environmentId: EnvironmentId | null;
  readonly connectionPhase: EnvironmentConnectionPhase;
  /** The computer is saved on this device, so its connection can be retried. */
  readonly canReconnect: boolean;
}): { readonly lastSeenAt: Date; readonly label: string | null } | null {
  const status = useRelayComputerStatus(input.environmentId);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const label =
    input.environmentId === null
      ? null
      : (discovery.environments.get(input.environmentId)?.environment.label ?? null);
  const connected = input.connectionPhase === "connected";
  const asleep = !connected && status?.kind === "asleep" ? status : null;
  const struggling = input.connectionPhase === "reconnecting" || input.connectionPhase === "error";

  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });

  const refreshedForRef = useRef<EnvironmentId | null>(null);
  useEffect(() => {
    if (
      input.environmentId === null ||
      !struggling ||
      status?.kind !== "online" ||
      refreshedForRef.current === input.environmentId
    ) {
      return;
    }
    refreshedForRef.current = input.environmentId;
    void refreshDiscovery(undefined);
  }, [input.environmentId, refreshDiscovery, status?.kind, struggling]);

  const environmentId = input.environmentId;
  const shouldPoll = asleep !== null && input.canReconnect && environmentId !== null;
  useEffect(() => {
    if (!shouldPoll || environmentId === null) return;
    const timer = setInterval(() => {
      void retryEnvironment(environmentId);
    }, ASLEEP_RECONNECT_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [environmentId, retryEnvironment, shouldPoll]);

  return asleep === null ? null : { lastSeenAt: asleep.lastSeenAt, label };
}

/** The empty state for a computer that is asleep: no spinner, nothing to do. */
export function AsleepComputerNotice(props: {
  readonly environmentLabel: string;
  readonly lastSeenAt: Date;
}) {
  const nowMs = useMountTimeMs();
  return (
    <View className="flex-1 items-center justify-center px-8">
      <View className="max-w-[320px] items-center gap-3">
        <SymbolView
          name="moon"
          size={24}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <Text className="text-center text-lg font-t3-bold text-foreground">
          {`${props.environmentLabel} is asleep`}
        </Text>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          It reconnects on its own when it wakes; nothing to re-pair.
        </Text>
        <Text className="text-center text-xs text-foreground-muted">
          {`Last seen ${formatLastSeen(props.lastSeenAt, nowMs)}`}
        </Text>
      </View>
    </View>
  );
}
