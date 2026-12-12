import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { InterruptThreadTurnInput } from "@t3tools/client-runtime/operations";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { useEnvironmentServerConfig, useProject, useThreadShell } from "../../state/entities";
import { subagentCardDetail } from "./subagent-card-presentation";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

type SubagentRowSubagent = Pick<
  OrchestrationV2Subagent,
  | "threadId"
  | "childThreadId"
  | "model"
  | "driver"
  | "providerInstanceId"
  | "title"
  | "prompt"
  | "status"
  | "progress"
  | "result"
>;

type StoppableSubagent = Pick<
  OrchestrationV2Subagent,
  | "id"
  | "threadId"
  | "childThreadId"
  | "origin"
  | "driver"
  | "runId"
  | "nativeTaskRef"
  | "status"
  | "startedAt"
>;

/**
 * Build the `interruptTurn` payload for stopping a running subagent, or `null`
 * when the subagent is not stoppable. Mirrors Web's `ThreadRelationshipsControl`.
 */
export function resolveSubagentStopInput(
  subagent: StoppableSubagent,
): InterruptThreadTurnInput | null {
  if (subagent.startedAt === null || !isOrchestrationV2WorkActive(subagent.status)) {
    return null;
  }
  if (subagent.origin === "app_owned") {
    return subagent.childThreadId === null ? null : { threadId: subagent.childThreadId };
  }
  if (
    subagent.driver === "claudeAgent" &&
    subagent.runId !== null &&
    subagent.nativeTaskRef?.strength === "strong" &&
    subagent.nativeTaskRef.nativeId !== null
  ) {
    return { threadId: subagent.threadId, subagentId: subagent.id };
  }
  return null;
}

/**
 * One agent as shown in the Agents sheet and transcript cards: status, model,
 * workspace changes, and recent progress or result. Callers own the press
 * target and pass their own elapsed timer so ticking stays isolated.
 */
export function SubagentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
  readonly elapsed: ReactNode;
  readonly onStop?: (() => void) | undefined;
  readonly stopping?: boolean | undefined;
  readonly stopDisabled?: boolean | undefined;
}) {
  const presentation = resolveSubagentRowPresentation(props.subagent);
  const detail = subagentCardDetail(presentation.detail);
  return (
    <View className="flex-row gap-3">
      <View className="h-5 justify-center">
        <SubagentStatusDot tone={presentation.tone} placement="sheet" />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
            <Text
              numberOfLines={1}
              className="min-w-0 shrink font-t3-medium text-sm text-foreground"
            >
              {presentation.title}
            </Text>
            <Text
              accessibilityElementsHidden
              importantForAccessibility="no"
              className="shrink-0 text-xs text-foreground-muted"
            >
              ·
            </Text>
            <Text
              className={cn(
                "shrink-0 text-xs font-t3-medium",
                SUBAGENT_TONE_TEXT_CLASS[presentation.tone],
              )}
            >
              {presentation.statusLabel}
            </Text>
          </View>
          {props.elapsed}
          {props.onStop ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Stop ${presentation.title}`}
              accessibilityState={{ disabled: Boolean(props.stopDisabled || props.stopping) }}
              disabled={props.stopDisabled || props.stopping}
              hitSlop={8}
              onPress={(event) => {
                event.stopPropagation();
                props.onStop?.();
              }}
              className="h-7 shrink-0 flex-row items-center gap-1 rounded-full bg-danger px-2.5 active:opacity-70 disabled:opacity-50"
            >
              {props.stopping ? (
                <ActivityIndicator size="small" />
              ) : (
                <SymbolView
                  name="stop.fill"
                  size={10}
                  tintColorClassName="accent-danger-foreground"
                />
              )}
              <Text className="text-xs font-t3-bold text-danger-foreground">Stop</Text>
            </Pressable>
          ) : null}
          {presentation.canOpenThread ? (
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
          ) : null}
        </View>
        <SubagentMetadata environmentId={props.environmentId} subagent={props.subagent} />
        {detail ? (
          <Text
            numberOfLines={3}
            className={cn(
              "text-xs text-foreground-muted",
              presentation.tone === "failed" && SUBAGENT_TONE_TEXT_CLASS.failed,
            )}
          >
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/** Uses shell data already held by the client, without loading child transcripts. */
function SubagentMetadata(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: SubagentRowSubagent;
}) {
  const { environmentId, subagent } = props;
  const config = useEnvironmentServerConfig(environmentId);
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === subagent.providerInstanceId,
  );
  const parent = useThreadShell(scopeThreadRef(environmentId, subagent.threadId))?.source;
  const child = useThreadShell(
    subagent.childThreadId === null ? null : scopeThreadRef(environmentId, subagent.childThreadId),
  )?.source;
  const parentProject = useProject(
    parent ? scopeProjectRef(environmentId, parent.projectId) : null,
  );
  const childProject = useProject(child ? scopeProjectRef(environmentId, child.projectId) : null);
  const { modelLabel, workspace } = resolveSubagentMetadata({
    model: subagent.model,
    provider,
    parentThread: parent,
    childThread: child,
    parentProject,
    childProject,
  });
  return (
    <View className="min-w-0 flex-row items-center gap-1.5">
      <ProviderIcon
        provider={provider?.driver ?? subagent.driver}
        iconUrl={provider?.iconUrl}
        size={12}
      />
      <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
        {provider ? `${resolveProviderInstanceDisplayName(provider)} · ` : ""}
        {modelLabel}
      </Text>
      {workspace.map(({ label, value }) => (
        // The row reads this label in place of the icon. collapsable keeps the
        // view (and label) from being flattened away without making it a
        // separate accessibility stop.
        <View
          key={label}
          collapsable={false}
          accessibilityLabel={`${label}: ${value}`}
          className="min-w-0 shrink flex-row items-center gap-1.5"
        >
          <Text className="text-xs text-foreground-muted">·</Text>
          <SymbolView
            name={label === "Branch" ? "arrow.triangle.branch" : "folder"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
          <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}
