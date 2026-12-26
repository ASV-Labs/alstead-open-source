import { AGENT_TEMPLATES, FEATURED_TEMPLATE_KEYS } from "@alstead/client-runtime/agent-templates";
import type { Agent, AgentId, EnvironmentId, ThreadId } from "@alstead/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import { TabletopSplitLayout, useTabletopSplit } from "../layout/TabletopSplitLayout";
import { AgentFace } from "./AgentFace";
import { BoardCardDetailContent, OnlineCardDetailContent } from "./BoardCardDetailContent";
import { BoardCardTile, StatusLightBadge, onlineCardLight } from "./BoardCardTile";
import { BotCard } from "./BotCard";
import { BotDetailContent } from "./BotDetailContent";
import { HireBotSheet } from "./HireBotSheet";
import { NewBoardCardForm } from "./NewBoardCardForm";
import { groupCardsByBot } from "./boardLogic";
import {
  useBoardEnvironmentChoices,
  useBoardSelectionControls,
  useBoardState,
  usePrimaryBoardEnvironmentId,
} from "./useBoardState";

export function BoardDetailPane() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentId = usePrimaryBoardEnvironmentId();
  const environments = useBoardEnvironmentChoices();
  const board = useBoardState(environmentId);
  const allProjects = useProjects();
  const { selectedProjectId, inspection, setInspection } = useBoardSelectionControls();

  const [containerWidth, setContainerWidth] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [explicitOverview, setExplicitOverview] = useState(false);
  const tabletopSplit = useTabletopSplit();
  const [hireState, setHireState] = useState<{
    readonly open: boolean;
    readonly agent?: Agent | null;
    readonly templateKey?: string | null;
  }>({ open: false });
  const [composerForAgentId, setComposerForAgentId] = useState<AgentId | null | undefined>(
    undefined,
  );

  const projects = useMemo(
    () =>
      environmentId
        ? allProjects.filter(
            (project) => project.environmentId === environmentId && !project.isScratch,
          )
        : [],
    [allProjects, environmentId],
  );
  const projectTitles = useMemo(
    () =>
      new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project.title])),
    [projects],
  );

  const activeAgents = useMemo(
    () => board.snapshot.agents.filter((agent) => !agent.retired),
    [board.snapshot.agents],
  );
  const botGroups = useMemo(
    () =>
      groupCardsByBot(board.snapshot, selectedProjectId ? { projectId: selectedProjectId } : {}),
    [board.snapshot, selectedProjectId],
  );
  const featuredTemplates = useMemo(
    () =>
      AGENT_TEMPLATES.filter((t) => (FEATURED_TEMPLATE_KEYS as readonly string[]).includes(t.key)),
    [],
  );

  // In split master-detail mode, automatically focus the highest-priority bot
  // (waiting on you -> doing -> first active) unless the user explicitly tapped "All bots".
  const priorityBot = useMemo(() => {
    const withAgent = botGroups.filter((group) => group.agent !== null);
    return (
      withAgent.find((group) => group.counts.waitingOnYou > 0)?.agent ??
      withAgent.find((group) => group.counts.doing > 0)?.agent ??
      withAgent[0]?.agent ??
      null
    );
  }, [botGroups]);

  useEffect(() => {
    if (inspection.kind !== "overview") {
      setExplicitOverview(false);
      return;
    }
    if (!explicitOverview && priorityBot !== null) {
      setInspection({ kind: "bot", agentId: priorityBot.id });
    }
  }, [explicitOverview, inspection.kind, priorityBot, setInspection]);

  const openThread = useCallback(
    (envId: EnvironmentId, threadId: ThreadId) => {
      navigation.navigate("Thread", { environmentId: envId, threadId });
    },
    [navigation],
  );

  const handleCardAction = useCallback(async (id: string, action: () => Promise<boolean>) => {
    setBusyId(id);
    try {
      await action();
    } finally {
      setBusyId(null);
    }
  }, []);

  const handleChat = useCallback(
    async (agent: Agent, projectId: (typeof projects)[number]["id"]) => {
      if (!environmentId) return;
      const threadId = await board.openAgentChat(agent.id, projectId);
      if (threadId) {
        openThread(environmentId, threadId);
      }
    },
    [board, environmentId, openThread],
  );

  if (!environmentId) {
    return (
      <View className="flex-1 items-center justify-center px-10">
        <EmptyState
          title="Connect a computer"
          detail="Sign in with Alstead or connect to a computer in Settings > Computers to see your bots and cards."
          variant="plain"
        />
      </View>
    );
  }

  if (board.isLoading) {
    return <LoadingScreen message="Loading bots & cards…" />;
  }

  if (board.error) {
    return (
      <View className="flex-1 items-center justify-center px-10">
        <EmptyState
          title="Board unavailable on this computer"
          detail="Update Workshop on this computer to 1.2.0 or newer to manage bots and cards."
          variant="plain"
        />
      </View>
    );
  }

  const selectedCard =
    inspection.kind === "card"
      ? (board.snapshot.cards.find((c) => c.id === inspection.cardId) ?? null)
      : null;
  const selectedOnlineCard =
    inspection.kind === "onlineCard"
      ? (board.syncStatus?.alsteadCards.find((c) => c.id === inspection.cardId) ?? null)
      : null;
  const selectedAgent =
    inspection.kind === "bot"
      ? (board.snapshot.agents.find((a) => a.id === inspection.agentId) ?? null)
      : null;

  const isWide = containerWidth >= 600;
  const templateRows = useMemo(() => {
    const step = isWide ? 2 : 1;
    const rows: Array<typeof featuredTemplates> = [];
    for (let index = 0; index < featuredTemplates.length; index += step) {
      rows.push(featuredTemplates.slice(index, index + step));
    }
    return rows;
  }, [featuredTemplates, isWide]);
  const activeEnvironmentLabel =
    environments.find((e) => e.environmentId === environmentId)?.environmentLabel ?? "Computer";

  // Tabletop / Flex Mode: upper half previews the focused Bot or Card; lower half
  // provides a thumb-friendly Action Deck (Accept / Send back / Chat / Open thread).
  const activeCardForFlex =
    selectedCard ??
    (selectedAgent
      ? (board.snapshot.cards.find(
          (c) => c.agentId === selectedAgent.id && (c.status === "waiting" || c.status === "doing"),
        ) ??
        board.snapshot.cards.find((c) => c.agentId === selectedAgent.id) ??
        null)
      : null);

  if (tabletopSplit && (selectedCard || selectedOnlineCard || selectedAgent)) {
    const primaryProjectForAgent =
      selectedAgent !== null
        ? ((selectedProjectId && selectedAgent.projectIds.includes(selectedProjectId)
            ? selectedProjectId
            : selectedAgent.projectIds[0]) ??
          projects[0]?.id ??
          null)
        : null;
    return (
      <View className="flex-1 bg-screen">
        <TabletopSplitLayout
          split={tabletopSplit}
          deckLabel="Flex Board Deck"
          upper={
            <ScrollView
              className="flex-1"
              contentInsetAdjustmentBehavior="automatic"
              contentContainerStyle={{ padding: 16, gap: 12 }}
              showsVerticalScrollIndicator={false}
            >
              {selectedCard ? (
                <BoardCardDetailContent
                  card={selectedCard}
                  snapshot={board.snapshot}
                  environmentId={environmentId}
                  projectTitle={projectTitles.get(`${environmentId}:${selectedCard.projectId}`)}
                  busy={busyId === selectedCard.id}
                  onMutate={board.mutate}
                  onOpenThread={openThread}
                />
              ) : selectedOnlineCard ? (
                <OnlineCardDetailContent
                  card={selectedOnlineCard}
                  busy={busyId === selectedOnlineCard.id}
                  onDecide={board.decideOnlineCard}
                />
              ) : selectedAgent ? (
                <BotDetailContent
                  agent={selectedAgent}
                  snapshot={board.snapshot}
                  environmentId={environmentId}
                  projectTitles={projectTitles}
                  activeProjectId={selectedProjectId}
                  busyCardId={busyId}
                  onChat={(agent, projId) => void handleChat(agent, projId)}
                  onNewCardForBot={(agent) => setComposerForAgentId(agent.id)}
                  onTogglePaused={(agent) =>
                    void board.mutate({
                      type: "setAgentPaused",
                      input: { id: agent.id, paused: !agent.paused },
                    })
                  }
                  onEditBot={(agent) => setHireState({ open: true, agent })}
                  onSelectCard={(card) => setInspection({ kind: "card", cardId: card.id })}
                  onCardAction={(id, action) => void handleCardAction(id, action)}
                  onMutateCardStart={(card) =>
                    board.mutate({ type: "startCard", input: { id: card.id } })
                  }
                  onMutateCardReview={(card, decision) =>
                    board.mutate({ type: "reviewCard", input: { id: card.id, decision } })
                  }
                  onMutateCardRetry={(card) =>
                    board.mutate({ type: "moveCard", input: { id: card.id, status: "today" } })
                  }
                  onOpenThread={openThread}
                />
              ) : null}
            </ScrollView>
          }
          lower={
            <ScrollView
              className="flex-1"
              contentContainerStyle={{ padding: 14, gap: 10 }}
              showsVerticalScrollIndicator={false}
            >
              {/* Quick bot switcher row */}
              {activeAgents.length > 1 ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 8 }}
                >
                  {activeAgents.map((agent) => {
                    const active = inspection.kind === "bot" && inspection.agentId === agent.id;
                    return (
                      <Pressable
                        key={agent.id}
                        accessibilityRole="button"
                        onPress={() => {
                          void Haptics.selectionAsync();
                          setInspection({ kind: "bot", agentId: agent.id });
                        }}
                        className={cn(
                          "min-h-10 flex-row items-center gap-2 rounded-full border px-3 py-1.5 active:opacity-80",
                          active ? "border-primary bg-primary" : "border-border bg-subtle",
                        )}
                      >
                        <AgentFace face={agent.face} size={20} />
                        <Text
                          className={cn(
                            "text-xs font-t3-bold",
                            active ? "text-primary-foreground" : "text-foreground",
                          )}
                        >
                          {agent.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              {/* Thumb-friendly primary card/bot actions */}
              <View className="flex-row flex-wrap gap-2">
                {activeCardForFlex &&
                activeCardForFlex.status === "waiting" &&
                activeCardForFlex.waitingOn?.type === "you" &&
                activeCardForFlex.waitingOn.reason === "review" ? (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busyId === activeCardForFlex.id}
                      onPress={() => {
                        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                        void handleCardAction(activeCardForFlex.id, () =>
                          board.mutate({
                            type: "reviewCard",
                            input: { id: activeCardForFlex.id, decision: "accept" },
                          }),
                        );
                      }}
                      className="min-h-12 flex-1 items-center justify-center rounded-2xl bg-primary px-4 active:opacity-80 disabled:opacity-50"
                    >
                      <Text className="text-sm font-t3-bold text-primary-foreground">Accept</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busyId === activeCardForFlex.id}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        void handleCardAction(activeCardForFlex.id, () =>
                          board.mutate({
                            type: "reviewCard",
                            input: { id: activeCardForFlex.id, decision: "send_back" },
                          }),
                        );
                      }}
                      className="min-h-12 flex-1 items-center justify-center rounded-2xl border border-border bg-subtle px-4 active:opacity-80 disabled:opacity-50"
                    >
                      <Text className="text-sm font-t3-bold text-foreground">Send back</Text>
                    </Pressable>
                  </>
                ) : activeCardForFlex && activeCardForFlex.status === "today" ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={busyId === activeCardForFlex.id}
                    onPress={() =>
                      void handleCardAction(activeCardForFlex.id, () =>
                        board.mutate({
                          type: "startCard",
                          input: { id: activeCardForFlex.id },
                        }),
                      )
                    }
                    className="min-h-12 flex-1 items-center justify-center rounded-2xl bg-primary px-4 active:opacity-80"
                  >
                    <Text className="text-sm font-t3-bold text-primary-foreground">Start card</Text>
                  </Pressable>
                ) : null}

                {activeCardForFlex?.threadId ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => openThread(environmentId, activeCardForFlex.threadId!)}
                    className="min-h-12 flex-1 items-center justify-center rounded-2xl border border-border bg-subtle px-4 active:opacity-80"
                  >
                    <Text className="text-sm font-t3-bold text-foreground">Open thread</Text>
                  </Pressable>
                ) : null}

                {selectedAgent && primaryProjectForAgent ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void handleChat(selectedAgent, primaryProjectForAgent)}
                    className="min-h-12 flex-1 items-center justify-center rounded-2xl border border-border bg-subtle px-4 active:opacity-80"
                  >
                    <Text className="text-sm font-t3-bold text-foreground">
                      Chat with {selectedAgent.name}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </ScrollView>
          }
        />
        {hireState.open ? (
          <HireBotSheet
            environmentId={environmentId}
            projects={projects}
            editingAgent={hireState.agent}
            initialTemplateKey={hireState.templateKey}
            onMutate={board.mutate}
            onClose={() => setHireState({ open: false })}
          />
        ) : null}
      </View>
    );
  }

  return (
    <View
      className="flex-1 bg-screen"
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (Math.abs(nextWidth - containerWidth) > 2) {
          setContainerWidth(nextWidth);
        }
      }}
    >
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: 20,
          paddingBottom: Math.max(insets.bottom, 24) + 24,
          gap: 16,
        }}
      >
        {/* Top bar */}
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <View className="flex-row flex-wrap items-center gap-2">
            {inspection.kind !== "overview" ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setExplicitOverview(true);
                  setInspection({ kind: "overview" });
                }}
                className="min-h-10 flex-row items-center gap-1 rounded-full bg-subtle px-3.5 py-1.5 active:opacity-75"
              >
                <SymbolView name="chevron.left" size={13} tintColorClassName="accent-foreground" />
                <Text className="text-xs font-t3-medium text-foreground">All bots</Text>
              </Pressable>
            ) : null}
            <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
              {activeEnvironmentLabel}
              {selectedProjectId ? ` · ${projectTitles.get(selectedProjectId) ?? "Project"}` : ""}
              {" · "}
              {activeAgents.length} {activeAgents.length === 1 ? "bot" : "bots"}
            </Text>
          </View>

          <View className="flex-row items-center gap-2">
            {projects.length > 0 && (!selectedAgent || composerForAgentId !== undefined) ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setComposerForAgentId((current) => (current === undefined ? null : undefined))
                }
                className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75"
              >
                <Text className="text-xs font-t3-medium text-foreground">
                  {composerForAgentId !== undefined ? "Close" : "+ File card"}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => setHireState({ open: true })}
              className="min-h-10 flex-row items-center gap-1 rounded-full bg-primary px-4 py-2 active:opacity-75"
            >
              <SymbolView name="plus" size={12} tintColorClassName="accent-primary-foreground" />
              <Text className="text-xs font-t3-bold text-primary-foreground">Hire bot</Text>
            </Pressable>
          </View>
        </View>

        {composerForAgentId !== undefined && projects.length > 0 ? (
          <NewBoardCardForm
            agents={activeAgents}
            projects={projects}
            initialAgentId={composerForAgentId}
            initialProjectId={selectedProjectId}
            onCancel={() => setComposerForAgentId(undefined)}
            onSubmit={async (card) => {
              const ok = await board.mutate({ type: "createCard", input: card });
              if (ok) setComposerForAgentId(undefined);
              return ok;
            }}
          />
        ) : null}

        {/* Active Inspection: Card, Online Card, or Bot */}
        {selectedCard ? (
          <BoardCardDetailContent
            card={selectedCard}
            snapshot={board.snapshot}
            environmentId={environmentId}
            projectTitle={projectTitles.get(`${environmentId}:${selectedCard.projectId}`)}
            busy={busyId === selectedCard.id}
            onMutate={board.mutate}
            onOpenThread={openThread}
          />
        ) : selectedOnlineCard ? (
          <OnlineCardDetailContent
            card={selectedOnlineCard}
            busy={busyId === selectedOnlineCard.id}
            onDecide={board.decideOnlineCard}
          />
        ) : selectedAgent ? (
          <BotDetailContent
            agent={selectedAgent}
            snapshot={board.snapshot}
            environmentId={environmentId}
            projectTitles={projectTitles}
            activeProjectId={selectedProjectId}
            busyCardId={busyId}
            onChat={(agent, projId) => void handleChat(agent, projId)}
            onNewCardForBot={(agent) => setComposerForAgentId(agent.id)}
            onTogglePaused={(agent) =>
              void board.mutate({
                type: "setAgentPaused",
                input: { id: agent.id, paused: !agent.paused },
              })
            }
            onEditBot={(agent) => setHireState({ open: true, agent })}
            onSelectCard={(card) => setInspection({ kind: "card", cardId: card.id })}
            onCardAction={(id, action) => void handleCardAction(id, action)}
            onMutateCardStart={(card) =>
              board.mutate({ type: "startCard", input: { id: card.id } })
            }
            onMutateCardReview={(card, decision) =>
              board.mutate({ type: "reviewCard", input: { id: card.id, decision } })
            }
            onMutateCardRetry={(card) =>
              board.mutate({ type: "moveCard", input: { id: card.id, status: "today" } })
            }
            onOpenThread={openThread}
          />
        ) : activeAgents.length === 0 ? (
          /* Inviting Empty Team Showcase */
          <View className="gap-4 rounded-2xl border border-border bg-card p-5">
            <View className="gap-1">
              <Text className="text-lg font-t3-bold text-foreground">Build your bot team</Text>
              <Text className="text-sm text-foreground-muted">
                Hire specialist teammates — each gets its own face, brain, and permission mode, and
                runs your cards as live Workshop threads.
              </Text>
            </View>
            <View className="gap-2.5">
              {templateRows.map((row) => (
                <View
                  key={row.map((item) => item.key).join(":")}
                  className={isWide ? "flex-row gap-3" : "gap-2.5"}
                >
                  {row.map((template) => (
                    <Pressable
                      key={template.key}
                      accessibilityRole="button"
                      onPress={() => {
                        void Haptics.selectionAsync();
                        setHireState({ open: true, templateKey: template.key });
                      }}
                      className={cn(
                        "flex-row items-start gap-3 rounded-2xl border border-border bg-screen p-3.5 active:opacity-80",
                        isWide && "min-w-0 flex-1",
                      )}
                    >
                      <AgentFace face={template.face} size={36} />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
                          {template.name} · {template.role}
                        </Text>
                        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                          {template.description}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                  {isWide && row.length === 1 ? <View className="flex-1" /> : null}
                </View>
              ))}
            </View>
          </View>
        ) : (
          /* Default Split-Pane Overview: All Bots WITH their Cards */
          <View className="gap-5">
            {botGroups.map((group) => (
              <View key={group.key} className="gap-2.5">
                {group.agent ? (
                  <BotCard
                    agent={group.agent}
                    snapshot={board.snapshot}
                    counts={group.counts}
                    light={group.light}
                    activeProjectId={selectedProjectId}
                    onPress={() => setInspection({ kind: "bot", agentId: group.agent!.id })}
                    onChat={() => {
                      const projId =
                        (selectedProjectId && group.agent!.projectIds.includes(selectedProjectId)
                          ? selectedProjectId
                          : group.agent!.projectIds[0]) ?? projects[0]?.id;
                      if (projId) void handleChat(group.agent!, projId);
                    }}
                    onNewCard={() => setComposerForAgentId(group.agent!.id)}
                    onTogglePaused={() =>
                      void board.mutate({
                        type: "setAgentPaused",
                        input: { id: group.agent!.id, paused: !group.agent!.paused },
                      })
                    }
                  />
                ) : (
                  <Text className="px-1 text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                    Unassigned cards ({group.cards.length})
                  </Text>
                )}

                {group.cards.length > 0 ? (
                  <View className="gap-2 pl-2">
                    {group.cards.map((card) => (
                      <BoardCardTile
                        key={card.id}
                        card={card}
                        snapshot={board.snapshot}
                        projectTitle={projectTitles.get(`${environmentId}:${card.projectId}`)}
                        busy={busyId === card.id}
                        hideAgentRow={group.agent !== null}
                        showActions
                        onPress={() => setInspection({ kind: "card", cardId: card.id })}
                        onStart={() =>
                          void handleCardAction(card.id, () =>
                            board.mutate({ type: "startCard", input: { id: card.id } }),
                          )
                        }
                        onAccept={() =>
                          void handleCardAction(card.id, () =>
                            board.mutate({
                              type: "reviewCard",
                              input: { id: card.id, decision: "accept" },
                            }),
                          )
                        }
                        onSendBack={() =>
                          void handleCardAction(card.id, () =>
                            board.mutate({
                              type: "reviewCard",
                              input: { id: card.id, decision: "send_back" },
                            }),
                          )
                        }
                        onRetry={() =>
                          void handleCardAction(card.id, () =>
                            board.mutate({
                              type: "moveCard",
                              input: { id: card.id, status: "today" },
                            }),
                          )
                        }
                        onOpenThread={
                          card.threadId
                            ? () => openThread(environmentId, card.threadId!)
                            : undefined
                        }
                      />
                    ))}
                  </View>
                ) : null}
              </View>
            ))}

            {board.syncStatus?.configured && board.syncStatus.alsteadCards.length > 0 ? (
              <View className="gap-2">
                <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                  Alstead Online ({board.syncStatus.alsteadCards.length})
                </Text>
                {board.syncStatus.alsteadCards.map((card) => {
                  const light = onlineCardLight(card);
                  return (
                    <Pressable
                      key={card.id}
                      accessibilityRole="button"
                      onPress={() => setInspection({ kind: "onlineCard", cardId: card.id })}
                      className="rounded-2xl border border-border bg-card p-4 active:opacity-80"
                    >
                      <View className="flex-row items-start justify-between gap-2">
                        <Text className="flex-1 text-base font-t3-bold text-foreground">
                          {card.title}
                        </Text>
                        <StatusLightBadge dotColor={light.dotColor} word={light.word} />
                      </View>
                      <Text className="mt-1 text-xs text-foreground-muted">
                        {card.waitReason ??
                          (card.agentName ? `Assigned to ${card.agentName}` : "Alstead Online")}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>

      {hireState.open ? (
        <HireBotSheet
          environmentId={environmentId}
          projects={projects}
          editingAgent={hireState.agent}
          initialTemplateKey={hireState.templateKey}
          onMutate={board.mutate}
          onClose={() => setHireState({ open: false })}
        />
      ) : null}
    </View>
  );
}
