import type {
  Agent,
  AgentBoardMutation,
  AgentBoardSnapshot,
  AgentId,
  AgentPermissionMode,
  AlsteadBoardCard,
  BoardCard,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppSheet } from "../../components/AppSheet";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { AgentFace } from "./AgentFace";
import { StatusLightBadge, onlineCardLight } from "./BoardCardTile";
import {
  BOARD_PERMISSION_MODE_LABELS,
  boardCardReasonLine,
  boardCardStatusLight,
} from "./boardLogic";

const PERMISSION_MODES: ReadonlyArray<AgentPermissionMode> = [
  "approval-required",
  "auto",
  "full-access",
];

export function BoardCardDetailContent(props: {
  readonly card: BoardCard;
  readonly snapshot: AgentBoardSnapshot;
  readonly environmentId: EnvironmentId;
  readonly projectTitle?: string | null;
  readonly busy: boolean;
  readonly onMutate: (input: AgentBoardMutation) => Promise<boolean>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onCloseAfterAction?: () => void;
}) {
  const { card, snapshot } = props;
  const [sendBackNote, setSendBackNote] = useState("");
  const activeAgents = snapshot.agents.filter((agent) => !agent.retired);
  const assignedAgent = snapshot.agents.find((agent) => agent.id === card.agentId) ?? null;
  const parentCard = card.parentCardId
    ? (snapshot.cards.find((candidate) => candidate.id === card.parentCardId) ?? null)
    : null;
  const light = boardCardStatusLight(card);
  const waitingReason = card.waitingOn?.type === "you" ? card.waitingOn.reason : null;

  const runMutation = async (input: AgentBoardMutation, closeAfter = false) => {
    const ok = await props.onMutate(input);
    if (ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (closeAfter) props.onCloseAfterAction?.();
    }
  };

  return (
    <View className="gap-4">
      <View className="flex-row items-start justify-between gap-2">
        <Text className="flex-1 text-xl font-t3-bold text-foreground">{card.title}</Text>
        <StatusLightBadge dotColor={light.dotColor} word={light.word} />
      </View>

      <View className="flex-row flex-wrap items-center gap-2">
        {assignedAgent ? (
          <View className="flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1">
            <AgentFace face={assignedAgent.face} size={18} />
            <Text className="text-xs font-t3-medium text-foreground">{assignedAgent.name}</Text>
          </View>
        ) : (
          <View className="rounded-full bg-subtle px-2.5 py-1">
            <Text className="text-xs text-foreground-muted">Unassigned</Text>
          </View>
        )}
        {props.projectTitle ? (
          <View className="rounded-full bg-subtle px-2.5 py-1">
            <Text className="text-xs text-foreground-muted">{props.projectTitle}</Text>
          </View>
        ) : null}
        {parentCard ? (
          <View className="rounded-full bg-subtle px-2.5 py-1">
            <Text className="text-xs text-foreground-muted">
              ↳ Handed off from {parentCard.title}
            </Text>
          </View>
        ) : null}
      </View>

      <Text className="text-sm text-foreground-muted">{boardCardReasonLine(card, snapshot)}</Text>

      {card.waitingOn?.type === "you" && card.waitingOn.message.trim().length > 0 ? (
        <View className="rounded-2xl border border-warning bg-warning-surface p-3.5">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-warning-foreground">
            Needs your decision
          </Text>
          <Text className="mt-1 text-sm text-warning-foreground">{card.waitingOn.message}</Text>
        </View>
      ) : null}

      <View className="rounded-2xl border border-border bg-card p-4">
        <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
          Done when
        </Text>
        <Text className="mt-1 text-sm text-foreground">{card.doneWhen}</Text>
      </View>

      {card.notes.trim().length > 0 ? (
        <View className="rounded-2xl border border-border bg-card p-4">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Notes
          </Text>
          <Text className="mt-1 text-sm text-foreground">{card.notes}</Text>
        </View>
      ) : null}

      {card.status !== "done" ? (
        <View className="gap-3 rounded-2xl border border-border bg-card p-4">
          <View className="gap-1.5">
            <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
              Assigned bot
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 8 }}
            >
              <Pressable
                accessibilityRole="button"
                disabled={props.busy}
                onPress={() =>
                  void runMutation({
                    type: "updateCard",
                    input: { id: card.id, agentId: null },
                  })
                }
                className={cn(
                  "min-h-10 items-center justify-center rounded-full px-3.5 py-2",
                  card.agentId === null ? "bg-primary" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    card.agentId === null ? "text-primary-foreground" : "text-foreground",
                  )}
                >
                  Unassigned
                </Text>
              </Pressable>
              {activeAgents.map((bot: Agent) => {
                const picked = card.agentId === bot.id;
                return (
                  <Pressable
                    key={bot.id}
                    accessibilityRole="button"
                    disabled={props.busy}
                    onPress={() =>
                      void runMutation({
                        type: "updateCard",
                        input: { id: card.id, agentId: bot.id as AgentId },
                      })
                    }
                    className={cn(
                      "min-h-10 flex-row items-center gap-1.5 rounded-full px-3 py-2",
                      picked ? "bg-primary" : "bg-subtle",
                    )}
                  >
                    <AgentFace face={bot.face} size={18} />
                    <Text
                      className={cn(
                        "text-xs font-t3-medium",
                        picked ? "text-primary-foreground" : "text-foreground",
                      )}
                    >
                      {bot.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          <View className="gap-1.5">
            <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
              Asking mode
            </Text>
            <View className="flex-row flex-wrap gap-1.5">
              <Pressable
                accessibilityRole="button"
                disabled={props.busy}
                onPress={() =>
                  void runMutation({
                    type: "updateCard",
                    input: { id: card.id, permissionMode: null },
                  })
                }
                className={cn(
                  "min-h-10 items-center justify-center rounded-full px-3 py-1.5",
                  card.permissionMode === null ? "bg-primary" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "text-2xs font-t3-medium",
                    card.permissionMode === null ? "text-primary-foreground" : "text-foreground",
                  )}
                >
                  Inherit
                </Text>
              </Pressable>
              {PERMISSION_MODES.map((mode) => (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  disabled={props.busy}
                  onPress={() =>
                    void runMutation({
                      type: "updateCard",
                      input: { id: card.id, permissionMode: mode },
                    })
                  }
                  className={cn(
                    "min-h-10 items-center justify-center rounded-full px-3 py-1.5",
                    card.permissionMode === mode ? "bg-primary" : "bg-subtle",
                  )}
                >
                  <Text
                    className={cn(
                      "text-2xs font-t3-medium",
                      card.permissionMode === mode ? "text-primary-foreground" : "text-foreground",
                    )}
                  >
                    {BOARD_PERMISSION_MODE_LABELS[mode]}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>
      ) : null}

      {waitingReason === "review" ? (
        <View className="gap-2 rounded-2xl border border-border bg-card p-4">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Review feedback (optional for send back)
          </Text>
          <TextInput
            accessibilityLabel="Send back feedback"
            placeholder="What should change?"
            value={sendBackNote}
            onChangeText={setSendBackNote}
            multiline
            textAlignVertical="top"
            className="min-h-16 rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground"
          />
        </View>
      ) : null}

      <View className="flex-row flex-wrap items-center gap-2">
        {waitingReason === "start" ? (
          <Pressable
            accessibilityRole="button"
            disabled={props.busy}
            onPress={() => void runMutation({ type: "startCard", input: { id: card.id } }, true)}
            className="min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2.5 active:opacity-75 disabled:opacity-50"
          >
            <Text className="text-sm font-t3-bold text-primary-foreground">Start</Text>
          </Pressable>
        ) : null}

        {waitingReason === "review" ? (
          <>
            <Pressable
              accessibilityRole="button"
              disabled={props.busy}
              onPress={() =>
                void runMutation(
                  { type: "reviewCard", input: { id: card.id, decision: "accept" } },
                  true,
                )
              }
              className="min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-bold text-primary-foreground">Accept</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={props.busy}
              onPress={() =>
                void runMutation(
                  {
                    type: "reviewCard",
                    input: {
                      id: card.id,
                      decision: "send_back",
                      ...(sendBackNote.trim() ? { note: sendBackNote.trim() } : {}),
                    },
                  },
                  true,
                )
              }
              className="min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-medium text-foreground">Send back</Text>
            </Pressable>
          </>
        ) : null}

        {waitingReason === "failed" || waitingReason === "blocked" ? (
          <Pressable
            accessibilityRole="button"
            disabled={props.busy}
            onPress={() =>
              void runMutation({ type: "moveCard", input: { id: card.id, status: "today" } }, true)
            }
            className="min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2.5 active:opacity-75 disabled:opacity-50"
          >
            <Text className="text-sm font-t3-bold text-primary-foreground">Retry card</Text>
          </Pressable>
        ) : null}

        {card.threadId !== null ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => props.onOpenThread(props.environmentId, card.threadId!)}
            className="min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-75"
          >
            <Text className="text-sm font-t3-medium text-foreground">Open thread</Text>
          </Pressable>
        ) : null}

        {card.status === "today" || card.status === "waiting" || card.status === "done" ? (
          <Pressable
            accessibilityRole="button"
            disabled={props.busy}
            onPress={() =>
              void runMutation(
                { type: "moveCard", input: { id: card.id, status: "archived" } },
                true,
              )
            }
            className="min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-75 disabled:opacity-50"
          >
            <Text className="text-sm font-t3-medium text-foreground-muted">Archive</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function OnlineCardDetailContent(props: {
  readonly card: AlsteadBoardCard;
  readonly busy: boolean;
  readonly onDecide: (
    cardId: string,
    decision: "accept" | "send_back",
    note?: string,
  ) => Promise<boolean>;
  readonly onCloseAfterAction?: () => void;
}) {
  const { card } = props;
  const [note, setNote] = useState("");
  const light = onlineCardLight(card);

  const decide = async (decision: "accept" | "send_back") => {
    const ok = await props.onDecide(
      card.id,
      decision,
      decision === "send_back" ? note.trim() : undefined,
    );
    if (ok) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      props.onCloseAfterAction?.();
    }
  };

  return (
    <View className="gap-4">
      <View className="flex-row items-start justify-between gap-2">
        <Text className="flex-1 text-xl font-t3-bold text-foreground">{card.title}</Text>
        <StatusLightBadge dotColor={light.dotColor} word={light.word} />
      </View>
      <Text className="text-sm text-foreground-muted">
        {card.waitReason ??
          (card.agentName ? `Assigned to ${card.agentName}` : "Synced from Alstead Online")}
      </Text>
      {card.doneWhen ? (
        <View className="rounded-2xl border border-border bg-card p-4">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Done when
          </Text>
          <Text className="mt-1 text-sm text-foreground">{card.doneWhen}</Text>
        </View>
      ) : null}
      {card.status === "waiting_you" ? (
        <>
          <TextInput
            accessibilityLabel="What should change"
            placeholder="What should change? (required to send back)"
            value={note}
            onChangeText={setNote}
            multiline
            textAlignVertical="top"
            className="min-h-16 rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground"
          />
          <View className="flex-row flex-wrap gap-2">
            <Pressable
              accessibilityRole="button"
              disabled={props.busy}
              onPress={() => void decide("accept")}
              className="min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-bold text-primary-foreground">Accept</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={props.busy || note.trim().length === 0}
              onPress={() => void decide("send_back")}
              className="min-h-11 items-center justify-center rounded-full bg-subtle px-4 py-2.5 active:opacity-75 disabled:opacity-50"
            >
              <Text className="text-sm font-t3-medium text-foreground">Send back</Text>
            </Pressable>
          </View>
        </>
      ) : null}
    </View>
  );
}

export function BoardCardModalSheet(props: {
  readonly card: BoardCard;
  readonly snapshot: AgentBoardSnapshot;
  readonly environmentId: EnvironmentId;
  readonly projectTitle?: string | null;
  readonly busy: boolean;
  readonly onMutate: (input: AgentBoardMutation) => Promise<boolean>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <AppSheet title="Card" onClose={props.onClose}>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: 20,
          paddingBottom: Math.max(insets.bottom, 20) + 16,
        }}
      >
        <BoardCardDetailContent
          card={props.card}
          snapshot={props.snapshot}
          environmentId={props.environmentId}
          projectTitle={props.projectTitle}
          busy={props.busy}
          onMutate={props.onMutate}
          onOpenThread={(envId, threadId) => {
            props.onClose();
            props.onOpenThread(envId, threadId);
          }}
          onCloseAfterAction={props.onClose}
        />
      </ScrollView>
    </AppSheet>
  );
}
