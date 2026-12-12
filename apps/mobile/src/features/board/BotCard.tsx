import type { Agent, AgentBoardSnapshot, ProjectId } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { AgentFace } from "./AgentFace";
import {
  BOARD_PERMISSION_MODE_LABELS,
  STATUS_LIGHT_COLORS,
  agentStatusLight,
  countAgentCards,
  formatAgentModelLabel,
  type AgentCardCounts,
  type StatusLightPresentation,
} from "./boardLogic";

export function BotCard(props: {
  readonly agent: Agent;
  readonly snapshot: AgentBoardSnapshot;
  readonly counts?: AgentCardCounts;
  readonly light?: StatusLightPresentation | null;
  readonly selected?: boolean;
  readonly compact?: boolean;
  readonly activeProjectId?: ProjectId | null;
  readonly onPress?: () => void;
  readonly onChat?: () => void;
  readonly onNewCard?: () => void;
  readonly onTogglePaused?: () => void;
}) {
  const { agent } = props;
  const light = props.light !== undefined ? props.light : agentStatusLight(agent, props.snapshot);
  const counts =
    props.counts ??
    countAgentCards(
      agent.id,
      props.snapshot,
      props.activeProjectId ? { projectId: props.activeProjectId } : {},
    );
  const canChat =
    props.onChat !== undefined &&
    (props.activeProjectId ? agent.projectIds.includes(props.activeProjectId) : true);
  const statusWord = light?.word ?? (agent.retired ? "Retired" : agent.paused ? "Paused" : "Idle");
  const modelLabel = formatAgentModelLabel(agent.modelSelection);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${agent.name}, ${agent.job}, ${statusWord}, ${counts.total} cards`}
      accessibilityState={props.selected !== undefined ? { selected: props.selected } : undefined}
      onPress={props.onPress}
      className={cn(
        "rounded-2xl border p-3.5",
        props.selected ? "border-primary bg-subtle" : "border-border bg-card",
        agent.retired && "opacity-70",
      )}
      style={props.compact ? { width: 256 } : undefined}
    >
      <View className="flex-row items-start gap-3">
        <AgentFace
          face={agent.face}
          size={props.compact ? 38 : 42}
          statusDotColor={light?.dotColor ?? null}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="flex-1 text-base font-t3-bold text-foreground" numberOfLines={1}>
              {agent.name}
            </Text>
            <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5">
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 999,
                  backgroundColor: light?.dotColor ?? STATUS_LIGHT_COLORS.idle,
                }}
              />
              <Text className="text-2xs font-t3-medium text-foreground-muted">{statusWord}</Text>
            </View>
          </View>
          <Text className="text-xs text-foreground-muted" numberOfLines={props.compact ? 1 : 2}>
            {agent.job}
          </Text>
          <View className="mt-1 flex-row flex-wrap items-center gap-1.5">
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted" numberOfLines={1}>
                {modelLabel}
              </Text>
            </View>
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {BOARD_PERMISSION_MODE_LABELS[agent.defaultPermissionMode]}
              </Text>
            </View>
            {agent.autoPickup ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-2xs font-t3-medium text-foreground-muted">Auto-pickup</Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>

      {/* Card summary counters */}
      <View className="mt-3 flex-row flex-wrap items-center gap-1.5">
        {counts.waitingOnYou > 0 ? (
          <View className="rounded-full border border-warning bg-warning-surface px-2 py-0.5">
            <Text className="text-2xs font-t3-bold text-warning-foreground">
              {counts.waitingOnYou} waiting
            </Text>
          </View>
        ) : null}
        {counts.doing > 0 ? (
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text className="text-2xs font-t3-medium text-foreground">{counts.doing} doing</Text>
          </View>
        ) : null}
        {counts.today > 0 ? (
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text className="text-2xs font-t3-medium text-foreground-muted">
              {counts.today} today
            </Text>
          </View>
        ) : null}
        {counts.done > 0 ? (
          <View className="rounded-full bg-subtle px-2 py-0.5">
            <Text className="text-2xs font-t3-medium text-foreground-muted">
              {counts.done} done
            </Text>
          </View>
        ) : null}
        {counts.total === 0 ? (
          <Text className="text-2xs text-foreground-muted">No open cards assigned</Text>
        ) : null}
      </View>

      {/* Quick Bot actions */}
      {!agent.retired && (canChat || props.onNewCard || props.onTogglePaused) ? (
        <View className="mt-2.5 flex-row flex-wrap items-center gap-1.5 border-t border-border-subtle pt-2.5">
          {canChat ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Chat with ${agent.name}`}
              onPress={(event) => {
                event.stopPropagation?.();
                props.onChat?.();
              }}
              className="min-h-9 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1.5 active:opacity-75"
            >
              <SymbolView name="text.bubble" size={12} tintColorClassName="accent-foreground" />
              <Text className="text-xs font-t3-medium text-foreground">Chat</Text>
            </Pressable>
          ) : null}
          {props.onNewCard ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`File card for ${agent.name}`}
              onPress={(event) => {
                event.stopPropagation?.();
                props.onNewCard?.();
              }}
              className="min-h-9 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1.5 active:opacity-75"
            >
              <SymbolView name="plus" size={11} tintColorClassName="accent-foreground" />
              <Text className="text-xs font-t3-medium text-foreground">Card</Text>
            </Pressable>
          ) : null}
          {props.onTogglePaused ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={agent.paused ? `Resume ${agent.name}` : `Pause ${agent.name}`}
              onPress={(event) => {
                event.stopPropagation?.();
                props.onTogglePaused?.();
              }}
              className="min-h-9 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1.5 active:opacity-75"
            >
              <SymbolView
                name={agent.paused ? "play" : "pause"}
                size={11}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {agent.paused ? "Resume" : "Pause"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}
