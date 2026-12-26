import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@alstead/client-runtime/connection";
import { scopeThreadRef } from "@alstead/client-runtime/environment";
import { squashAtomCommandFailure } from "@alstead/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@alstead/client-runtime/state/shell";
import {
  buildRecoveryTurnInput,
  formatThreadRecoveryDetails,
  isRecoveryAvailable,
  presentThreadRecovery,
  threadRecoveryProviderLabel,
} from "@alstead/client-runtime/state/threadRecovery";
import { type EnvironmentId, MessageId, type ServerConfig } from "@alstead/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { uuidv4 } from "../../lib/uuid";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Recovery for the thread's latest run: resume or retry a failed or stopped
 * turn, open provider setup after a sign-in failure, and schedule a resume
 * after a usage limit. Mirrors the web recovery banner and composer action.
 */
export function ThreadRecoveryCard({
  thread,
  environmentId,
  serverConfig,
  canOperateThread,
  connectionPhase,
  environmentLabel,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
  serverConfig: ServerConfig | null;
  canOperateThread: boolean;
  connectionPhase: EnvironmentConnectionPhase;
  environmentLabel: string | null;
}) {
  const navigation = useNavigation();
  const ref = scopeThreadRef(environmentId, thread.id);
  const recoveryState = useAtomValue(environmentThreadDetails.recoveryAtom(ref));
  const queue = useAtomValue(environmentThreadDetails.queueWorkflowAtom(ref));
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const resumeQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, "resume queue");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  const recovery = isRecoveryAvailable(recoveryState, serverConfig?.environment.capabilities)
    ? recoveryState
    : null;
  const usageLimited =
    thread.runtime?.status === "failed" && thread.runtime.lastErrorClass === "usage_limit";
  if (recovery === null && !usageLimited) return null;

  const providerLabel =
    recovery === null ? null : threadRecoveryProviderLabel(recovery, serverConfig?.providers ?? []);
  const presentation =
    recovery === null || providerLabel === null
      ? null
      : presentThreadRecovery(recovery, providerLabel);
  const details =
    recovery?.failure && providerLabel !== null
      ? formatThreadRecoveryDetails(recovery, {
          providerLabel,
          serverVersion: serverConfig?.environment.serverVersion ?? null,
        })
      : null;
  const disabledReason = !canOperateThread
    ? "This connection can't change threads."
    : connectionPhase !== "connected"
      ? `${environmentLabel ?? "This computer"} is disconnected.`
      : null;

  async function recover() {
    if (recovery === null || pending || disabledReason !== null) return;
    setPending(true);
    setError(null);
    try {
      const result = await startTurn({
        environmentId,
        input: buildRecoveryTurnInput(recovery, {
          threadId: thread.id,
          messageId: MessageId.make(uuidv4()),
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        }),
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (queue?.isHeld) await resumeQueue({ environmentId, input: { threadId: thread.id } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "This turn can no longer be resumed.");
    } finally {
      setPending(false);
    }
  }

  const openProviderSetup = () =>
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsProviderAccounts" },
    });

  const setupFirst = recovery?.primaryAction === "open_provider_setup";
  const title = usageLimited ? null : presentation?.title;
  return (
    <View
      className={
        usageLimited || setupFirst
          ? "mx-3 mb-2 gap-2 rounded-xl border border-warning-foreground/25 bg-screen p-3"
          : recovery?.runStatus === "failed"
            ? "mx-3 mb-2 gap-2 rounded-xl border border-danger-border bg-screen p-3"
            : "mx-3 mb-2 gap-2 rounded-xl border border-border bg-screen p-3"
      }
    >
      {usageLimited ? <UsageLimitSchedule thread={thread} environmentId={environmentId} /> : null}
      {title ? (
        <View accessibilityRole="alert" className="gap-1">
          <Text className="text-sm font-medium text-foreground">{title}</Text>
          <Text className="text-sm text-foreground-muted">
            {recovery?.kind === "resend"
              ? "Your message didn't reach the agent."
              : "The agent stopped before finishing."}
          </Text>
        </View>
      ) : recovery?.runStatus === "interrupted" ? (
        <Text className="text-sm text-foreground-muted">This turn was stopped.</Text>
      ) : null}
      {showDetails && recovery?.failure ? (
        <Text selectable className="text-xs text-foreground-muted">
          {recovery.failure.message}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {setupFirst && providerLabel !== null ? (
          <CardButton label={`Open ${providerLabel} setup`} primary onPress={openProviderSetup} />
        ) : null}
        {recovery !== null && presentation !== null && providerLabel !== null ? (
          <CardButton
            label={pending ? presentation.pendingLabel : presentation.actionLabel}
            accessibilityLabel={`${presentation.actionLabel} with ${providerLabel}`}
            primary={!setupFirst}
            disabled={pending || disabledReason !== null}
            busy={pending}
            onPress={() => void recover()}
          />
        ) : null}
        {details !== null ? (
          <>
            <CardButton
              label={showDetails ? "Hide details" : "Show details"}
              expanded={showDetails}
              onPress={() => setShowDetails((value) => !value)}
            />
            <CardButton
              label="Copy details"
              onPress={() => void Clipboard.setStringAsync(details)}
            />
          </>
        ) : null}
      </View>
      {recovery !== null && disabledReason !== null ? (
        <Text className="text-xs text-foreground-muted">{disabledReason}</Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function CardButton(props: {
  label: string;
  accessibilityLabel?: string;
  primary?: boolean;
  disabled?: boolean;
  busy?: boolean;
  expanded?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{
        disabled: props.disabled === true,
        busy: props.busy === true,
        ...(props.expanded === undefined ? {} : { expanded: props.expanded }),
      }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.primary
          ? "self-start rounded-lg bg-primary px-3 py-2 active:opacity-70 disabled:opacity-50"
          : "self-start rounded-lg bg-subtle px-3 py-2 active:opacity-70 disabled:opacity-50"
      }
    >
      <Text
        className={props.primary ? "text-sm text-primary-foreground" : "text-sm text-foreground"}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

/** Usage-limit reset time and the resume/snooze-at-reset scheduling controls. */
function UsageLimitSchedule({
  thread,
  environmentId,
}: {
  thread: EnvironmentThreadShell;
  environmentId: EnvironmentId;
}) {
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resetAt = thread.runtime?.usageLimitResetAt ?? null;
  const canSchedule =
    resetAt !== null &&
    Date.parse(resetAt) > Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const scheduled =
    recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume;
  const snoozed =
    recovery?.snooze === true &&
    recovery.runId === runId &&
    recovery.resetAt === resetAt &&
    resetAt !== null &&
    thread.snoozedUntil !== null &&
    Date.parse(thread.snoozedUntil) === Date.parse(resetAt);
  async function toggle(action: "resume" | "snooze") {
    if (!resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError("The reset time has passed. Retry the thread manually.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await updateMetadata({
        environmentId,
        input: {
          threadId: thread.id,
          limitRecovery: {
            runId,
            resetAt,
            ...(action === "resume" ? { autoResume: !scheduled } : { snooze: !snoozed }),
          },
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not change limit recovery.");
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Text accessibilityRole="alert" className="text-sm text-warning-foreground">
        {resetAt
          ? `Usage limit resets ${DateTime.toDateUtc(DateTime.makeUnsafe(resetAt)).toLocaleString()}.`
          : "The provider did not report a reset time. Resume when your limit is available."}
      </Text>
      {canSchedule && runId ? (
        <View className="flex-row flex-wrap gap-2">
          <CardButton
            label={scheduled ? "Cancel auto-resume" : "Resume at reset"}
            disabled={pending}
            busy={pending}
            onPress={() => void toggle("resume")}
          />
          <CardButton
            label={snoozed ? "Wake now" : "Snooze until reset"}
            disabled={pending || (!snoozed && Date.parse(resetAt!) <= Date.now())}
            busy={pending}
            onPress={() => void toggle("snooze")}
          />
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </>
  );
}
