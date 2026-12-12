import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { type ReactNode, useRef, useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { AppText as Text } from "../../components/AppText";
import { ListSection } from "../../components/ListSection";
import { SymbolView } from "../../components/AppSymbol";
import { showConfirmDialog } from "../../components/ConfirmDialogHost";
import { ControlPillMenu } from "../../components/ControlPill";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
} from "./managedRelayState";

const linkedAtFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function linkedAtLabel(value: string): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? "Link date unavailable"
    : `Linked ${linkedAtFormatter.format(linkedAt)}`;
}

function endpointLabel(environment: RelayClientEnvironmentRecord): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? "Reachable from anywhere"
    : "Notifications only";
}

function confirmDeregister(environment: RelayClientEnvironmentRecord, onConfirm: () => void) {
  const title = "Remove computer from your account?";
  const message = `“${environment.label}” will be removed from this account. It can no longer be reached from anywhere, and the computer slot on your plan becomes free. Direct local-network, pairing-code, and SSH connections on your devices are not changed.`;
  if (process.env.EXPO_OS === "ios") {
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: onConfirm },
    ]);
    return;
  }
  showConfirmDialog({ title, message, confirmText: "Remove", destructive: true, onConfirm });
}

/**
 * Every computer linked to the signed-in Alstead account, with account-level
 * removal. Mirrors the web account menu's "Computers and mobile clients";
 * connections on this device are managed in Settings > Computers instead.
 */
export function AccountComputers() {
  const environmentsState = useManagedRelayEnvironments();
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const mutationPendingRef = useRef(false);
  // Deregistered rows stay in the cached list until the refresh lands, so hide
  // them by the linkedAt they had. A re-link produces a new linkedAt and shows again.
  const [removedEnvironments, setRemovedEnvironments] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const handleDeregister = async (environment: RelayClientEnvironmentRecord) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await deregisterEnvironment({
      accountId,
      environmentId: environment.environmentId,
    });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);

    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      environmentsState.refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    const cause = squashAtomCommandFailure(result);
    const message = cause instanceof Error ? cause.message : "Could not remove the computer.";
    const traceId = findErrorTraceId(cause);
    console.error("[alstead-account] Could not remove computer", {
      environmentId: environment.environmentId,
      message,
      traceId,
      cause,
    });
    Alert.alert(
      "Could not remove computer",
      traceId ? `${message}\n\nTrace ID: ${traceId}` : message,
      traceId
        ? [
            {
              text: "Copy trace ID",
              onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
            },
            { text: "OK", style: "cancel" },
          ]
        : undefined,
    );
  };

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt,
  );
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);
  const errorTraceId = environmentsState.errorTraceId;

  return (
    <ListSection
      title="Computers on your account"
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh computers"
          disabled={environmentsState.isPending}
          onPress={environmentsState.refresh}
          className="px-2 py-1 active:opacity-60 disabled:opacity-40"
        >
          <SymbolView
            name="arrow.clockwise"
            size={15}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      }
      footer="Connections on this device are managed in Settings > Computers."
    >
      {environmentsState.error ? (
        <>
          <AccountRow title="Could not load your computers" subtitle={environmentsState.error} />
          {errorTraceId ? (
            <AccountButtonRow
              label="Copy trace ID"
              onPress={() => {
                copyTextWithHaptic(errorTraceId, { target: "connection-trace-id" });
              }}
            />
          ) : null}
        </>
      ) : isInitialLoad ? (
        <View className="flex-row items-center gap-3 px-4 py-4">
          <AppActivityIndicator colorClassName={"accent-icon-muted"} size="small" />
          <Text className="text-base text-foreground-muted">Loading computers</Text>
        </View>
      ) : environments.length > 0 ? (
        environments.map((environment) => (
          <AccountRow
            key={environment.environmentId}
            title={environment.label}
            subtitle={`${linkedAtLabel(environment.linkedAt)} · ${endpointLabel(environment)}`}
            accessory={
              deregisteringEnvironmentId === environment.environmentId ? (
                <AppActivityIndicator colorClassName={"accent-icon-muted"} size="small" />
              ) : (
                <ControlPillMenu
                  actions={ENVIRONMENT_MENU_ACTIONS}
                  isAnchoredToRight
                  onPressAction={() =>
                    confirmDeregister(environment, () => void handleDeregister(environment))
                  }
                >
                  <Pressable
                    accessibilityLabel={`Actions for ${environment.label}`}
                    accessibilityRole="button"
                    disabled={deregisteringEnvironmentId !== null}
                    className="size-[30px] items-center justify-center active:opacity-60 disabled:opacity-50"
                  >
                    <View className="rotate-90">
                      <SymbolView
                        name="ellipsis"
                        size={18}
                        tintColorClassName={"accent-icon-muted"}
                        type="monochrome"
                      />
                    </View>
                  </Pressable>
                </ControlPillMenu>
              )
            }
          />
        ))
      ) : (
        <AccountRow
          title="No computers linked yet"
          subtitle="On your computer, open Workshop, sign in with the same Alstead account and turn on remote access in Settings."
        />
      )}
    </ListSection>
  );
}

const ENVIRONMENT_MENU_ACTIONS = [
  {
    id: "deregister",
    title: "Remove from account",
    image: "trash",
    attributes: { destructive: true },
  },
] satisfies MenuAction[];

function AccountRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  return (
    <View
      collapsable={false}
      className="flex-row items-center gap-3 border-b border-border-subtle px-4 py-3.5"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        <Text className="text-sm text-foreground-muted" numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </View>
  );
}

function AccountButtonRow(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="border-b border-border-subtle px-4 py-3.5 active:opacity-60"
    >
      <Text className="text-base font-t3-bold text-foreground">{props.label}</Text>
    </Pressable>
  );
}
