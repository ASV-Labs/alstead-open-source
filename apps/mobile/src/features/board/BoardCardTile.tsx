import type { Agent, AgentBoardSnapshot, AlsteadBoardCard, BoardCard } from "@t3tools/contracts";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { AgentFace } from "./AgentFace";
import { STATUS_LIGHT_COLORS, boardCardReasonLine, boardCardStatusLight } from "./boardLogic";

export function StatusLightBadge(props: { readonly dotColor: string; readonly word: string }) {
  return (
    <View
      accessibilityLabel={`Status: ${props.word}`}
      className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-0.5"
    >
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 999,
          backgroundColor: props.dotColor,
        }}
      />
      <Text className="text-2xs font-t3-medium text-foreground-muted">{props.word}</Text>
    </View>
  );
}

export function onlineCardLight(card: AlsteadBoardCard): {
  readonly word: string;
  readonly dotColor: string;
} {
  switch (card.status) {
    case "waiting_you":
      return { word: "Needs you", dotColor: STATUS_LIGHT_COLORS.waiting };
    case "doing":
      return { word: "Working", dotColor: STATUS_LIGHT_COLORS.working };
    case "done":
      return { word: "Done", dotColor: STATUS_LIGHT_COLORS.done };
    case "waiting_agent":
      return { word: "Waiting", dotColor: STATUS_LIGHT_COLORS.idle };
    case "today":
      return { word: "Today", dotColor: STATUS_LIGHT_COLORS.idle };
  }
}

export function BoardCardActionsRow(props: {
  readonly card: BoardCard;
  readonly busy: boolean;
  readonly onStart?: () => void;
  readonly onAccept?: () => void;
  readonly onSendBack?: () => void;
  readonly onRetry?: () => void;
  readonly onOpenThread?: () => void;
}) {
  const { card, busy } = props;
  const waitingYou = card.status === "waiting" && card.waitingOn?.type === "you";
  const hasAnyAction =
    (waitingYou && card.waitingOn?.reason === "start" && props.onStart) ||
    (waitingYou && card.waitingOn?.reason === "review" && (props.onAccept || props.onSendBack)) ||
    (waitingYou &&
      (card.waitingOn?.reason === "failed" || card.waitingOn?.reason === "blocked") &&
      props.onRetry) ||
    (card.threadId !== null && props.onOpenThread);

  if (!hasAnyAction) return null;

  return (
    <View className="mt-3 flex-row flex-wrap items-center gap-2">
      {waitingYou && card.waitingOn?.reason === "start" && props.onStart ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={props.onStart}
          className="min-h-10 items-center justify-center rounded-full bg-primary px-3.5 py-2 active:opacity-75 disabled:opacity-50"
        >
          <Text className="text-xs font-t3-medium text-primary-foreground">Start</Text>
        </Pressable>
      ) : null}
      {waitingYou && card.waitingOn?.reason === "review" ? (
        <>
          {props.onAccept ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={props.onAccept}
              className="min-h-10 items-center justify-center rounded-full bg-primary px-3.5 py-2 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-xs font-t3-medium text-primary-foreground">Accept</Text>
            </Pressable>
          ) : null}
          {props.onSendBack ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={props.onSendBack}
              className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-xs font-t3-medium text-foreground">Send back</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {waitingYou &&
      (card.waitingOn?.reason === "failed" || card.waitingOn?.reason === "blocked") &&
      props.onRetry ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={props.onRetry}
          className="min-h-10 items-center justify-center rounded-full bg-primary px-3.5 py-2 active:opacity-75 disabled:opacity-50"
        >
          <Text className="text-xs font-t3-medium text-primary-foreground">Retry card</Text>
        </Pressable>
      ) : null}
      {card.threadId && props.onOpenThread ? (
        <Pressable
          accessibilityRole="button"
          onPress={props.onOpenThread}
          className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75"
        >
          <Text className="text-xs font-t3-medium text-foreground">Open thread</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function BoardCardTile(props: {
  readonly card: BoardCard;
  readonly snapshot: AgentBoardSnapshot;
  readonly projectTitle?: string | null;
  readonly selected?: boolean;
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly hideAgentRow?: boolean;
  readonly showActions?: boolean;
  readonly onPress?: () => void;
  readonly onStart?: () => void;
  readonly onAccept?: () => void;
  readonly onSendBack?: () => void;
  readonly onRetry?: () => void;
  readonly onOpenThread?: () => void;
}) {
  const { card, snapshot } = props;
  const light = boardCardStatusLight(card);
  const agent: Agent | undefined = snapshot.agents.find((a) => a.id === card.agentId);
  const needsYou = card.status === "waiting" && card.waitingOn?.type === "you";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${card.title}, ${light.word}${agent ? `, ${agent.name}` : ""}`}
      accessibilityState={props.selected !== undefined ? { selected: props.selected } : undefined}
      onPress={props.onPress}
      className={cn(
        "rounded-2xl border",
        props.compact ? "p-3" : "p-4",
        props.selected
          ? "border-primary bg-subtle"
          : needsYou
            ? "border-warning bg-card"
            : "border-border bg-card",
      )}
    >
      {props.compact ? (
        <View className="gap-1.5">
          <Text className="text-sm font-t3-bold text-foreground" numberOfLines={2}>
            {card.title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-1.5">
            <StatusLightBadge dotColor={light.dotColor} word={light.word} />
            {card.parentCardId !== null ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-2xs font-t3-medium text-foreground-muted">↳ hand-off</Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : (
        <View className="flex-row items-start justify-between gap-2">
          <Text className="flex-1 text-base font-t3-bold text-foreground">{card.title}</Text>
          <StatusLightBadge dotColor={light.dotColor} word={light.word} />
        </View>
      )}

      {!props.hideAgentRow ||
      props.projectTitle ||
      (!props.compact && card.parentCardId !== null) ? (
        <View className="mt-1.5 flex-row flex-wrap items-center gap-1.5">
          {!props.hideAgentRow && agent ? (
            <View className="flex-row items-center gap-1.5">
              <AgentFace face={agent.face} size={18} />
              <Text className="text-xs font-t3-medium text-foreground">{agent.name}</Text>
            </View>
          ) : null}
          {props.projectTitle ? (
            <Text className="text-xs text-foreground-muted">
              {!props.hideAgentRow && agent ? `· ${props.projectTitle}` : props.projectTitle}
            </Text>
          ) : null}
          {!props.compact && card.parentCardId !== null ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted">↳ hand-off</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <Text className="mt-1.5 text-xs text-foreground-muted">
        {boardCardReasonLine(card, snapshot)}
      </Text>
      <Text className="mt-1.5 text-xs text-foreground-muted" numberOfLines={2}>
        Done when: {card.doneWhen}
      </Text>

      {props.showActions ? (
        <BoardCardActionsRow
          card={card}
          busy={Boolean(props.busy)}
          onStart={props.onStart}
          onAccept={props.onAccept}
          onSendBack={props.onSendBack}
          onRetry={props.onRetry}
          onOpenThread={props.onOpenThread}
        />
      ) : null}
    </Pressable>
  );
}
