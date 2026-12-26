import type {
  Agent,
  AgentBoardSnapshot,
  BoardCard,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@alstead/contracts";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppSheet } from "../../components/AppSheet";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { AgentFace } from "./AgentFace";
import { BoardCardTile, StatusLightBadge } from "./BoardCardTile";
import {
  BOARD_PERMISSION_MODE_LABELS,
  STATUS_LIGHT_COLORS,
  agentStatusLight,
  formatAgentModelLabel,
  groupCardsByBot,
} from "./boardLogic";

export function BotDetailContent(props: {
  readonly agent: Agent;
  readonly snapshot: AgentBoardSnapshot;
  readonly environmentId: EnvironmentId;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly activeProjectId: ProjectId | null;
  readonly busyCardId: string | null;
  readonly onChat: (agent: Agent, projectId: ProjectId) => void;
  readonly onNewCardForBot: (agent: Agent) => void;
  readonly onTogglePaused: (agent: Agent) => void;
  readonly onEditBot: (agent: Agent) => void;
  readonly onSelectCard: (card: BoardCard) => void;
  readonly onCardAction: (cardId: string, action: () => Promise<boolean>) => void;
  readonly onMutateCardStart: (card: BoardCard) => Promise<boolean>;
  readonly onMutateCardReview: (
    card: BoardCard,
    decision: "accept" | "send_back",
  ) => Promise<boolean>;
  readonly onMutateCardRetry: (card: BoardCard) => Promise<boolean>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}) {
  const { agent, snapshot } = props;
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const light = agentStatusLight(agent, snapshot);
  const statusWord = light?.word ?? (agent.retired ? "Retired" : agent.paused ? "Paused" : "Idle");
  const botGroup = groupCardsByBot(snapshot, { agentId: agent.id })[0] ?? {
    counts: { total: 0, waitingOnYou: 0, waiting: 0, doing: 0, today: 0, done: 0 },
    cards: [],
  };
  const chatProjectId =
    props.activeProjectId && agent.projectIds.includes(props.activeProjectId)
      ? props.activeProjectId
      : (agent.projectIds[0] ?? null);

  return (
    <View className="gap-4">
      <View className="flex-row items-start gap-3.5 rounded-2xl border border-border bg-card p-4">
        <AgentFace face={agent.face} size={52} statusDotColor={light?.dotColor ?? null} />
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="flex-1 text-xl font-t3-bold text-foreground" numberOfLines={1}>
              {agent.name}
            </Text>
            <StatusLightBadge
              dotColor={light?.dotColor ?? STATUS_LIGHT_COLORS.idle}
              word={statusWord}
            />
          </View>
          <Text className="text-sm text-foreground-muted">{agent.job}</Text>
          <View className="mt-1 flex-row flex-wrap items-center gap-1.5">
            <View className="rounded-full bg-subtle px-2.5 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {formatAgentModelLabel(agent.modelSelection)}
              </Text>
            </View>
            <View className="rounded-full bg-subtle px-2.5 py-0.5">
              <Text className="text-2xs font-t3-medium text-foreground-muted">
                {BOARD_PERMISSION_MODE_LABELS[agent.defaultPermissionMode]}
              </Text>
            </View>
            {agent.autoPickup ? (
              <View className="rounded-full bg-subtle px-2.5 py-0.5">
                <Text className="text-2xs font-t3-medium text-foreground-muted">Auto-pickup</Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>

      {/* Primary actions */}
      {!agent.retired ? (
        <View className="flex-row flex-wrap items-center gap-2">
          {chatProjectId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => props.onChat(agent, chatProjectId)}
              className="min-h-11 flex-row items-center gap-1.5 rounded-full bg-primary px-4 py-2 active:opacity-75"
            >
              <SymbolView
                name="text.bubble"
                size={14}
                tintColorClassName="accent-primary-foreground"
              />
              <Text className="text-xs font-t3-bold text-primary-foreground">
                Chat with {agent.name}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => props.onNewCardForBot(agent)}
            className="min-h-11 flex-row items-center gap-1.5 rounded-full bg-subtle px-4 py-2 active:opacity-75"
          >
            <SymbolView name="plus" size={13} tintColorClassName="accent-foreground" />
            <Text className="text-xs font-t3-medium text-foreground">File card</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => props.onTogglePaused(agent)}
            className="min-h-11 flex-row items-center gap-1.5 rounded-full bg-subtle px-4 py-2 active:opacity-75"
          >
            <SymbolView
              name={agent.paused ? "play" : "pause"}
              size={12}
              tintColorClassName="accent-foreground"
            />
            <Text className="text-xs font-t3-medium text-foreground">
              {agent.paused ? "Resume" : "Pause"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => props.onEditBot(agent)}
            className="min-h-11 flex-row items-center gap-1.5 rounded-full bg-subtle px-4 py-2 active:opacity-75"
          >
            <SymbolView name="pencil" size={13} tintColorClassName="accent-foreground" />
            <Text className="text-xs font-t3-medium text-foreground">Edit</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Standing instructions preview */}
      {agent.instructions.trim().length > 0 ? (
        <View className="rounded-2xl border border-border bg-card p-3.5">
          <Pressable
            accessibilityRole="button"
            onPress={() => setInstructionsOpen((open) => !open)}
            className="flex-row items-center justify-between gap-2"
          >
            <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
              Standing instructions
            </Text>
            <SymbolView
              name={instructionsOpen ? "chevron.up" : "chevron.down"}
              size={13}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          {instructionsOpen ? (
            <Text className="mt-2 text-xs leading-5 text-foreground">{agent.instructions}</Text>
          ) : null}
        </View>
      ) : null}

      {/* Bot's cards across all statuses */}
      <View className="gap-2.5">
        <View className="flex-row items-center justify-between">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            {agent.name}'s cards ({botGroup.cards.length})
          </Text>
          <Text className="text-2xs text-foreground-muted">
            {botGroup.counts.waitingOnYou} waiting · {botGroup.counts.doing} doing ·{" "}
            {botGroup.counts.today} today · {botGroup.counts.done} done
          </Text>
        </View>
        {botGroup.cards.length === 0 ? (
          <EmptyState
            title={`No cards for ${agent.name}`}
            detail={`Tap File card above to give ${agent.name} a job with a clear Done when.`}
            variant="plain"
          />
        ) : (
          botGroup.cards.map((card) => (
            <BoardCardTile
              key={card.id}
              card={card}
              snapshot={snapshot}
              projectTitle={props.projectTitles.get(`${props.environmentId}:${card.projectId}`)}
              busy={props.busyCardId === card.id}
              hideAgentRow
              showActions
              onPress={() => props.onSelectCard(card)}
              onStart={() => props.onCardAction(card.id, () => props.onMutateCardStart(card))}
              onAccept={() =>
                props.onCardAction(card.id, () => props.onMutateCardReview(card, "accept"))
              }
              onSendBack={() =>
                props.onCardAction(card.id, () => props.onMutateCardReview(card, "send_back"))
              }
              onRetry={() => props.onCardAction(card.id, () => props.onMutateCardRetry(card))}
              onOpenThread={
                card.threadId
                  ? () => props.onOpenThread(props.environmentId, card.threadId!)
                  : undefined
              }
            />
          ))
        )}
      </View>
    </View>
  );
}

export function BotDetailModalSheet(props: {
  readonly agent: Agent;
  readonly snapshot: AgentBoardSnapshot;
  readonly environmentId: EnvironmentId;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly activeProjectId: ProjectId | null;
  readonly busyCardId: string | null;
  readonly onChat: (agent: Agent, projectId: ProjectId) => void;
  readonly onNewCardForBot: (agent: Agent) => void;
  readonly onTogglePaused: (agent: Agent) => void;
  readonly onEditBot: (agent: Agent) => void;
  readonly onSelectCard: (card: BoardCard) => void;
  readonly onCardAction: (cardId: string, action: () => Promise<boolean>) => void;
  readonly onMutateCardStart: (card: BoardCard) => Promise<boolean>;
  readonly onMutateCardReview: (
    card: BoardCard,
    decision: "accept" | "send_back",
  ) => Promise<boolean>;
  readonly onMutateCardRetry: (card: BoardCard) => Promise<boolean>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <AppSheet title={props.agent.name} onClose={props.onClose}>
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: 20,
          paddingBottom: Math.max(insets.bottom, 20) + 16,
        }}
      >
        <BotDetailContent
          agent={props.agent}
          snapshot={props.snapshot}
          environmentId={props.environmentId}
          projectTitles={props.projectTitles}
          activeProjectId={props.activeProjectId}
          busyCardId={props.busyCardId}
          onChat={(agent, projectId) => {
            props.onClose();
            props.onChat(agent, projectId);
          }}
          onNewCardForBot={(agent) => {
            props.onClose();
            props.onNewCardForBot(agent);
          }}
          onTogglePaused={props.onTogglePaused}
          onEditBot={(agent) => {
            props.onClose();
            props.onEditBot(agent);
          }}
          onSelectCard={(card) => {
            props.onClose();
            props.onSelectCard(card);
          }}
          onCardAction={props.onCardAction}
          onMutateCardStart={props.onMutateCardStart}
          onMutateCardReview={props.onMutateCardReview}
          onMutateCardRetry={props.onMutateCardRetry}
          onOpenThread={(envId, threadId) => {
            props.onClose();
            props.onOpenThread(envId, threadId);
          }}
        />
      </ScrollView>
    </AppSheet>
  );
}
