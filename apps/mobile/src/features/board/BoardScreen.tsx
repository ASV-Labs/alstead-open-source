import { AGENT_TEMPLATES, FEATURED_TEMPLATE_KEYS } from "@t3tools/client-runtime/agent-templates";
import type {
  Agent,
  AgentId,
  AgentPermissionMode,
  BoardCard,
  BoardCardId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo, useState } from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { cn } from "../../lib/cn";
import { deriveWindowSizeClass } from "../../lib/layout";
import { useProjects } from "../../state/entities";
import { useWorkspaceTabs } from "../workspace/WorkspaceTabsContext";
import { AgentFace } from "./AgentFace";
import {
  BoardCardDetailContent,
  BoardCardModalSheet,
  OnlineCardDetailContent,
} from "./BoardCardDetailContent";
import { BoardCardTile, StatusLightBadge, onlineCardLight } from "./BoardCardTile";
import { BotCard } from "./BotCard";
import { BotDetailContent, BotDetailModalSheet } from "./BotDetailContent";
import { HireBotSheet } from "./HireBotSheet";
import { NewBoardCardForm } from "./NewBoardCardForm";
import {
  BOARD_PERMISSION_MODE_LABELS,
  BOARD_VIEW_TABS,
  STATUS_LIGHT_COLORS,
  agentStatusLight,
  countAgentCards,
  groupBoardCards,
  groupCardsByBot,
} from "./boardLogic";
import {
  useBoardEnvironmentChoices,
  useBoardSelectionControls,
  useBoardState,
  usePrimaryBoardEnvironmentId,
} from "./useBoardState";

const PROJECT_MODE_CYCLE: ReadonlyArray<AgentPermissionMode | null> = [
  null,
  "approval-required",
  "auto",
  "full-access",
];

export function BoardScreen(props: { readonly sidebar?: boolean }) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const sizeClass = deriveWindowSizeClass(width);
  const workspace = useWorkspaceTabs();
  const bottomClearance = workspace?.bottomClearance ?? Math.max(insets.bottom, 16);
  const searchQuery = workspace?.state.tabs.board.query ?? "";

  const environmentId = usePrimaryBoardEnvironmentId();
  const environments = useBoardEnvironmentChoices();
  const board = useBoardState(environmentId);
  const allProjects = useProjects();
  const {
    selectedProjectId,
    setSelectedProjectId,
    viewTab,
    setViewTab,
    selectedAgentFilterId,
    setSelectedAgentFilterId,
    inspection,
    setInspection,
    setSelectedEnvironmentId,
  } = useBoardSelectionControls();

  const [composerOpenForBot, setComposerOpenForBot] = useState<AgentId | null | undefined>(
    undefined,
  );
  const [modalCardId, setModalCardId] = useState<BoardCardId | null>(null);
  const [modalBotId, setModalBotId] = useState<AgentId | null>(null);
  const [hireState, setHireState] = useState<{
    readonly open: boolean;
    readonly agent?: Agent | null;
    readonly templateKey?: string | null;
  }>({ open: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [onlineSendBackId, setOnlineSendBackId] = useState<string | null>(null);
  const [onlineNote, setOnlineNote] = useState("");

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
  const retiredAgents = useMemo(
    () => board.snapshot.agents.filter((agent) => agent.retired),
    [board.snapshot.agents],
  );
  const featuredTemplates = useMemo(
    () =>
      AGENT_TEMPLATES.filter((t) => (FEATURED_TEMPLATE_KEYS as readonly string[]).includes(t.key)),
    [],
  );

  const groupedByStatus = useMemo(
    () =>
      groupBoardCards(board.snapshot, {
        projectId: selectedProjectId,
        agentId: selectedAgentFilterId,
        query: searchQuery,
      }),
    [board.snapshot, selectedProjectId, selectedAgentFilterId, searchQuery],
  );
  const groupedByBot = useMemo(
    () =>
      groupCardsByBot(board.snapshot, {
        projectId: selectedProjectId,
        agentId: selectedAgentFilterId,
        query: searchQuery,
      }),
    [board.snapshot, selectedProjectId, selectedAgentFilterId, searchQuery],
  );

  const activeStatusCards = viewTab === "bots" ? [] : groupedByStatus[viewTab];
  const activeCardId =
    inspection.kind === "card" ? inspection.cardId : (activeStatusCards[0]?.id ?? null);
  const twoPaneActiveCard = useMemo(
    () => board.snapshot.cards.find((c) => c.id === activeCardId) ?? null,
    [board.snapshot.cards, activeCardId],
  );
  const twoPaneActiveOnlineCard = useMemo(
    () =>
      inspection.kind === "onlineCard"
        ? (board.syncStatus?.alsteadCards.find((c) => c.id === inspection.cardId) ?? null)
        : null,
    [board.syncStatus?.alsteadCards, inspection],
  );
  const twoPaneActiveBot = useMemo(
    () =>
      inspection.kind === "bot"
        ? (board.snapshot.agents.find((a) => a.id === inspection.agentId) ?? null)
        : null,
    [board.snapshot.agents, inspection],
  );

  const modalCard = useMemo(
    () => (modalCardId ? (board.snapshot.cards.find((c) => c.id === modalCardId) ?? null) : null),
    [board.snapshot.cards, modalCardId],
  );
  const modalBot = useMemo(
    () => (modalBotId ? (board.snapshot.agents.find((a) => a.id === modalBotId) ?? null) : null),
    [board.snapshot.agents, modalBotId],
  );

  const openThread = useCallback(
    (envId: EnvironmentId, threadId: ThreadId) => {
      navigation.navigate("Thread", { environmentId: envId, threadId });
    },
    [navigation],
  );

  const handleCardAction = useCallback(async (cardId: string, action: () => Promise<boolean>) => {
    setBusyId(cardId);
    try {
      await action();
    } finally {
      setBusyId(null);
    }
  }, []);

  const handleOpenBotChat = useCallback(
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
      <View className="flex-1 items-center justify-center px-8">
        <EmptyState
          title="Connect a computer"
          detail="Sign in with Alstead or connect to a computer in Settings > Computers to see your bots and cards."
          variant="plain"
        />
      </View>
    );
  }

  if (board.isLoading) {
    return <LoadingScreen message="Loading bots & board…" />;
  }

  if (board.error) {
    return (
      <View className="flex-1 items-center justify-center px-8">
        <EmptyState
          title="Board unavailable on this computer"
          detail="Update Workshop on this computer to 1.2.0 or newer to view and act on your bots and cards."
          variant="plain"
        />
      </View>
    );
  }

  const showTwoPaneBoard = !props.sidebar && sizeClass !== "compact";
  const selectedProjectMode =
    selectedProjectId !== null
      ? (board.snapshot.projectSettings.find((s) => s.projectId === selectedProjectId)
          ?.permissionMode ?? null)
      : null;

  const cycleProjectMode = () => {
    if (!selectedProjectId) return;
    const currentIdx = PROJECT_MODE_CYCLE.indexOf(selectedProjectMode);
    const nextMode = PROJECT_MODE_CYCLE[(currentIdx + 1) % PROJECT_MODE_CYCLE.length] ?? null;
    void Haptics.selectionAsync();
    void board.mutate({
      type: "setProjectMode",
      input: { projectId: selectedProjectId, permissionMode: nextMode },
    });
  };

  const selectBot = (agent: Agent) => {
    void Haptics.selectionAsync();
    if (props.sidebar || showTwoPaneBoard) {
      setInspection({ kind: "bot", agentId: agent.id });
    } else {
      setModalBotId(agent.id);
    }
  };

  const selectCard = (card: BoardCard) => {
    void Haptics.selectionAsync();
    if (props.sidebar || showTwoPaneBoard) {
      setInspection({ kind: "card", cardId: card.id });
    } else {
      setModalCardId(card.id);
    }
  };

  const renderBotActionsForCard = (card: BoardCard, hideAgentRow = false) => {
    const selected =
      (props.sidebar || showTwoPaneBoard) &&
      inspection.kind === "card" &&
      inspection.cardId === card.id;
    return (
      <BoardCardTile
        key={card.id}
        card={card}
        snapshot={board.snapshot}
        projectTitle={projectTitles.get(`${environmentId}:${card.projectId}`)}
        selected={selected}
        busy={busyId === card.id}
        compact={props.sidebar}
        hideAgentRow={hideAgentRow}
        showActions={!showTwoPaneBoard && !props.sidebar}
        onPress={() => selectCard(card)}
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
        onOpenThread={card.threadId ? () => openThread(environmentId, card.threadId!) : undefined}
      />
    );
  };

  const renderMainScroll = (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: bottomClearance + 24,
        gap: 14,
      }}
    >
      {/* Computer & Project Filters */}
      {environments.length > 1 || projects.length > 1 || selectedProjectId !== null ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 6, alignItems: "center" }}
        >
          {environments.length > 1
            ? environments.map((env) => {
                const picked = env.environmentId === environmentId;
                return (
                  <Pressable
                    key={env.environmentId}
                    accessibilityRole="button"
                    onPress={() => {
                      void Haptics.selectionAsync();
                      setSelectedEnvironmentId(env.environmentId);
                      setSelectedProjectId(null);
                      setSelectedAgentFilterId(null);
                      setInspection({ kind: "overview" });
                    }}
                    className={cn(
                      "min-h-9 flex-row items-center gap-1.5 rounded-full px-3 py-1.5",
                      picked ? "bg-primary" : "bg-subtle",
                    )}
                  >
                    <SymbolView
                      name="desktopcomputer"
                      size={12}
                      tintColorClassName={
                        picked ? "accent-primary-foreground" : "accent-foreground"
                      }
                    />
                    <Text
                      className={cn(
                        "text-xs font-t3-medium",
                        picked ? "text-primary-foreground" : "text-foreground",
                      )}
                    >
                      {env.environmentLabel}
                      {env.activeAgentCount > 0 ? ` · ${env.activeAgentCount}` : ""}
                    </Text>
                  </Pressable>
                );
              })
            : null}

          {projects.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelectedProjectId(null)}
              className={cn(
                "min-h-9 items-center justify-center rounded-full px-3 py-1.5",
                selectedProjectId === null ? "bg-primary" : "bg-subtle",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-medium",
                  selectedProjectId === null ? "text-primary-foreground" : "text-foreground",
                )}
              >
                All projects
              </Text>
            </Pressable>
          ) : null}

          {projects.length > 1
            ? projects.map((project) => {
                const picked = selectedProjectId === project.id;
                return (
                  <Pressable
                    key={project.id}
                    accessibilityRole="button"
                    onPress={() => setSelectedProjectId(picked ? null : project.id)}
                    className={cn(
                      "min-h-9 items-center justify-center rounded-full px-3 py-1.5",
                      picked ? "bg-primary" : "bg-subtle",
                    )}
                  >
                    <Text
                      className={cn(
                        "text-xs font-t3-medium",
                        picked ? "text-primary-foreground" : "text-foreground",
                      )}
                    >
                      {project.title}
                    </Text>
                  </Pressable>
                );
              })
            : null}

          {selectedProjectId !== null ? (
            <Pressable
              accessibilityRole="button"
              onPress={cycleProjectMode}
              className="min-h-9 items-center justify-center rounded-full bg-subtle px-3 py-1.5 active:opacity-75"
            >
              <Text className="text-xs font-t3-medium text-foreground-muted">
                Asking:{" "}
                {selectedProjectMode
                  ? BOARD_PERMISSION_MODE_LABELS[selectedProjectMode]
                  : "Bot default"}
              </Text>
            </Pressable>
          ) : null}
        </ScrollView>
      ) : null}

      {/* Bots Header & Action Bar */}
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View>
          <Text className="text-base font-t3-bold text-foreground">
            Bots & Board ({activeAgents.length})
          </Text>
          <Text className="text-xs text-foreground-muted">
            {activeAgents.length === 0
              ? "Hire bots and assign them cards"
              : "Tap a bot to see all its cards, chat, or configure"}
          </Text>
        </View>
        <View className="flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            onPress={() => setHireState({ open: true })}
            className="min-h-10 flex-row items-center gap-1 rounded-full bg-primary px-3.5 py-2 active:opacity-75"
          >
            <SymbolView name="plus" size={12} tintColorClassName="accent-primary-foreground" />
            <Text className="text-xs font-t3-bold text-primary-foreground">Hire bot</Text>
          </Pressable>
          {projects.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                setComposerOpenForBot((current) => (current === undefined ? null : undefined))
              }
              className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75"
            >
              <Text className="text-xs font-t3-medium text-foreground">
                {composerOpenForBot !== undefined ? "Close" : "+ New card"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Inline New Card Composer */}
      {composerOpenForBot !== undefined && projects.length > 0 ? (
        <NewBoardCardForm
          agents={activeAgents}
          projects={projects}
          initialAgentId={composerOpenForBot ?? selectedAgentFilterId}
          initialProjectId={selectedProjectId}
          onCancel={() => setComposerOpenForBot(undefined)}
          onSubmit={async (card) => {
            const ok = await board.mutate({ type: "createCard", input: card });
            if (ok) {
              setComposerOpenForBot(undefined);
            }
            return ok;
          }}
        />
      ) : null}

      {/* View Mode Tabs: By bot | Waiting | Doing | Today | Done */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 6 }}
      >
        {BOARD_VIEW_TABS.map((tab) => {
          const active = viewTab === tab.key;
          const count =
            tab.key === "bots"
              ? groupedByBot.reduce((sum, group) => sum + group.cards.length, 0)
              : groupedByStatus[tab.key].length;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => {
                void Haptics.selectionAsync();
                setViewTab(tab.key);
              }}
              className={cn(
                "min-h-9 items-center justify-center rounded-full px-3.5 py-1.5",
                active ? "bg-primary" : "bg-subtle",
              )}
            >
              <Text
                className={cn(
                  "text-xs font-t3-medium",
                  active ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {tab.label} ({count})
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Empty Team Onboarding Card when 0 active bots */}
      {activeAgents.length === 0 ? (
        <View className="gap-3 rounded-2xl border border-dashed border-border bg-card p-4">
          <View className="gap-0.5">
            <Text className="text-sm font-t3-bold text-foreground">No bots hired yet</Text>
            <Text className="text-xs text-foreground-muted">
              Pick a specialist below — each bot gets its own face, brain, and cards.
            </Text>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 8 }}
          >
            {featuredTemplates.map((template) => (
              <Pressable
                key={template.key}
                accessibilityRole="button"
                onPress={() => {
                  void Haptics.selectionAsync();
                  setHireState({ open: true, templateKey: template.key });
                }}
                className="w-44 gap-2 rounded-2xl border border-border bg-screen p-3 active:opacity-80"
              >
                <View className="flex-row items-center gap-2">
                  <AgentFace face={template.face} size={28} />
                  <View className="min-w-0 flex-1">
                    <Text className="text-xs font-t3-bold text-foreground" numberOfLines={1}>
                      {template.name}
                    </Text>
                    <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                      {template.role}
                    </Text>
                  </View>
                </View>
                <Text className="text-2xs text-foreground-muted" numberOfLines={2}>
                  {template.description}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            onPress={() => setHireState({ open: true })}
            className="min-h-11 items-center justify-center rounded-full bg-primary py-2.5 active:opacity-75"
          >
            <Text className="text-xs font-t3-bold text-primary-foreground">
              Browse all {AGENT_TEMPLATES.length} templates
            </Text>
          </Pressable>
        </View>
      ) : viewTab !== "bots" ? (
        /* Horizontal Bots Filter Strip when in Waiting / Doing / Today / Done view */
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => setSelectedAgentFilterId(null)}
            className={cn(
              "min-h-10 items-center justify-center rounded-full px-3.5 py-1.5",
              selectedAgentFilterId === null ? "bg-primary" : "bg-subtle",
            )}
          >
            <Text
              className={cn(
                "text-xs font-t3-medium",
                selectedAgentFilterId === null ? "text-primary-foreground" : "text-foreground",
              )}
            >
              All bots ({activeAgents.length})
            </Text>
          </Pressable>
          {activeAgents.map((agent: Agent) => {
            const light = agentStatusLight(agent, board.snapshot);
            const selected = selectedAgentFilterId === agent.id;
            const counts = countAgentCards(agent.id, board.snapshot, {
              projectId: selectedProjectId,
            });
            return (
              <Pressable
                key={agent.id}
                accessibilityRole="button"
                onPress={() => setSelectedAgentFilterId(selected ? null : agent.id)}
                onLongPress={() => selectBot(agent)}
                className={cn(
                  "min-h-10 flex-row items-center gap-2 rounded-full px-3 py-1.5",
                  selected ? "bg-primary" : "bg-subtle",
                )}
              >
                <AgentFace
                  face={agent.face}
                  size={20}
                  statusDotColor={light?.dotColor ?? STATUS_LIGHT_COLORS.idle}
                />
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    selected ? "text-primary-foreground" : "text-foreground",
                  )}
                >
                  {agent.name} · {counts.total}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Main Content: By Bot (Each Bot Card + Its Cards) OR Status Cards List */}
      {viewTab === "bots" ? (
        groupedByBot.length === 0 ? (
          activeAgents.length === 0 && searchQuery.trim().length === 0 ? null : (
            <View className="py-6">
              <EmptyState
                title="No matching bots or cards"
                detail="Clear your search filter or hire a bot above to get started."
                variant="plain"
              />
            </View>
          )
        ) : (
          <View className="gap-4">
            {groupedByBot.map((group) => (
              <View key={group.key} className="gap-2">
                {group.agent ? (
                  <BotCard
                    agent={group.agent}
                    snapshot={board.snapshot}
                    counts={group.counts}
                    light={group.light}
                    selected={
                      (props.sidebar || showTwoPaneBoard) &&
                      inspection.kind === "bot" &&
                      inspection.agentId === group.agent.id
                    }
                    activeProjectId={selectedProjectId ?? projects[0]?.id ?? null}
                    onPress={() => selectBot(group.agent!)}
                    onChat={() => {
                      const projId =
                        (selectedProjectId && group.agent!.projectIds.includes(selectedProjectId)
                          ? selectedProjectId
                          : group.agent!.projectIds[0]) ?? projects[0]?.id;
                      if (projId) void handleOpenBotChat(group.agent!, projId);
                    }}
                    onNewCard={() => setComposerOpenForBot(group.agent!.id)}
                    onTogglePaused={() =>
                      void board.mutate({
                        type: "setAgentPaused",
                        input: { id: group.agent!.id, paused: !group.agent!.paused },
                      })
                    }
                  />
                ) : (
                  <Text className="px-1 text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                    Unassigned ({group.cards.length})
                  </Text>
                )}

                {group.cards.length > 0 ? (
                  <View className="gap-2 pl-2">
                    {group.cards.map((card) => renderBotActionsForCard(card, group.agent !== null))}
                  </View>
                ) : null}
              </View>
            ))}
          </View>
        )
      ) : activeStatusCards.length === 0 ? (
        <View className="py-8">
          <EmptyState
            title={`No ${viewTab} cards`}
            detail={
              viewTab === "waiting"
                ? "Nothing is waiting on you right now."
                : "Cards filed on this computer or synced from Alstead Online appear here."
            }
            variant="plain"
          />
        </View>
      ) : (
        <View className="gap-2.5">
          {activeStatusCards.map((card) => renderBotActionsForCard(card, false))}
        </View>
      )}

      {/* Synced Alstead Online Half of the Board */}
      {board.syncStatus?.configured && board.syncStatus.alsteadCards.length > 0 ? (
        <View className="mt-2 gap-2">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Alstead Online ({board.syncStatus.alsteadCards.length})
          </Text>
          {board.syncStatus.alsteadCards.map((card) => {
            const light = onlineCardLight(card);
            const busy = busyId === card.id;
            const selected =
              (props.sidebar || showTwoPaneBoard) &&
              inspection.kind === "onlineCard" &&
              inspection.cardId === card.id;
            const isReplying = onlineSendBackId === card.id;
            return (
              <Pressable
                key={card.id}
                accessibilityRole="button"
                onPress={() => {
                  if (props.sidebar || showTwoPaneBoard) {
                    setInspection({ kind: "onlineCard", cardId: card.id });
                  }
                }}
                className={cn(
                  "rounded-2xl border p-4",
                  selected ? "border-primary bg-subtle" : "border-border bg-card",
                )}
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
                {card.doneWhen ? (
                  <Text className="mt-1.5 text-xs text-foreground-muted" numberOfLines={2}>
                    Done when: {card.doneWhen}
                  </Text>
                ) : null}
                {!showTwoPaneBoard && card.status === "waiting_you" ? (
                  <View className="mt-3 gap-2">
                    {isReplying ? (
                      <TextInput
                        accessibilityLabel="What should change"
                        placeholder="What should change?"
                        value={onlineNote}
                        onChangeText={setOnlineNote}
                        className="rounded-xl border border-border bg-screen px-3 py-2 text-xs text-foreground"
                      />
                    ) : null}
                    <View className="flex-row flex-wrap gap-2">
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() =>
                          void handleCardAction(card.id, () =>
                            board.decideOnlineCard(card.id, "accept"),
                          )
                        }
                        className="min-h-10 items-center justify-center rounded-full bg-primary px-3.5 py-2 active:opacity-75 disabled:opacity-50"
                      >
                        <Text className="text-xs font-t3-medium text-primary-foreground">
                          Accept
                        </Text>
                      </Pressable>
                      {isReplying ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy || onlineNote.trim().length === 0}
                          onPress={() =>
                            void handleCardAction(card.id, async () => {
                              const ok = await board.decideOnlineCard(
                                card.id,
                                "send_back",
                                onlineNote.trim(),
                              );
                              if (ok) {
                                setOnlineSendBackId(null);
                                setOnlineNote("");
                              }
                              return ok;
                            })
                          }
                          className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75 disabled:opacity-50"
                        >
                          <Text className="text-xs font-t3-medium text-foreground">Send back</Text>
                        </Pressable>
                      ) : (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => {
                            setOnlineSendBackId(card.id);
                            setOnlineNote("");
                          }}
                          className="min-h-10 items-center justify-center rounded-full bg-subtle px-3.5 py-2 active:opacity-75 disabled:opacity-50"
                        >
                          <Text className="text-xs font-t3-medium text-foreground">Send back</Text>
                        </Pressable>
                      )}
                    </View>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Collapsible Retired Bots */}
      {retiredAgents.length > 0 ? (
        <View className="mt-2 gap-2">
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowRetired((open) => !open)}
            className="flex-row items-center justify-between rounded-xl bg-subtle px-3.5 py-2.5"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {showRetired ? "Hide retired bots" : `Show ${retiredAgents.length} retired bots`}
            </Text>
            <SymbolView
              name={showRetired ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          {showRetired
            ? retiredAgents.map((agent) => (
                <BotCard
                  key={agent.id}
                  agent={agent}
                  snapshot={board.snapshot}
                  onPress={() => selectBot(agent)}
                />
              ))
            : null}
        </View>
      ) : null}
    </ScrollView>
  );

  return (
    <>
      {!showTwoPaneBoard ? (
        renderMainScroll
      ) : (
        <View className="flex-1 flex-row">
          <View className="flex-1 border-r border-border">{renderMainScroll}</View>
          <ScrollView
            className="flex-1"
            contentContainerStyle={{
              padding: 20,
              paddingBottom: bottomClearance + 24,
              gap: 12,
            }}
          >
            {twoPaneActiveOnlineCard ? (
              <OnlineCardDetailContent
                card={twoPaneActiveOnlineCard}
                busy={busyId === twoPaneActiveOnlineCard.id}
                onDecide={board.decideOnlineCard}
              />
            ) : twoPaneActiveBot ? (
              <BotDetailContent
                agent={twoPaneActiveBot}
                snapshot={board.snapshot}
                environmentId={environmentId}
                projectTitles={projectTitles}
                activeProjectId={selectedProjectId ?? projects[0]?.id ?? null}
                busyCardId={busyId}
                onChat={(agent, projId) => void handleOpenBotChat(agent, projId)}
                onNewCardForBot={(agent) => setComposerOpenForBot(agent.id)}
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
            ) : twoPaneActiveCard ? (
              <BoardCardDetailContent
                card={twoPaneActiveCard}
                snapshot={board.snapshot}
                environmentId={environmentId}
                projectTitle={projectTitles.get(`${environmentId}:${twoPaneActiveCard.projectId}`)}
                busy={busyId === twoPaneActiveCard.id}
                onMutate={board.mutate}
                onOpenThread={openThread}
              />
            ) : (
              <EmptyState
                title="Select a bot or card"
                detail="Choose any bot or card on the left to inspect its status, reassign work, or open its live thread."
                variant="plain"
              />
            )}
          </ScrollView>
        </View>
      )}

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

      {modalBot ? (
        <BotDetailModalSheet
          agent={modalBot}
          snapshot={board.snapshot}
          environmentId={environmentId}
          projectTitles={projectTitles}
          activeProjectId={selectedProjectId ?? projects[0]?.id ?? null}
          busyCardId={busyId}
          onChat={(agent, projId) => void handleOpenBotChat(agent, projId)}
          onNewCardForBot={(agent) => setComposerOpenForBot(agent.id)}
          onTogglePaused={(agent) =>
            void board.mutate({
              type: "setAgentPaused",
              input: { id: agent.id, paused: !agent.paused },
            })
          }
          onEditBot={(agent) => setHireState({ open: true, agent })}
          onSelectCard={(card) => setModalCardId(card.id)}
          onCardAction={(id, action) => void handleCardAction(id, action)}
          onMutateCardStart={(card) => board.mutate({ type: "startCard", input: { id: card.id } })}
          onMutateCardReview={(card, decision) =>
            board.mutate({ type: "reviewCard", input: { id: card.id, decision } })
          }
          onMutateCardRetry={(card) =>
            board.mutate({ type: "moveCard", input: { id: card.id, status: "today" } })
          }
          onOpenThread={openThread}
          onClose={() => setModalBotId(null)}
        />
      ) : null}

      {modalCard ? (
        <BoardCardModalSheet
          card={modalCard}
          snapshot={board.snapshot}
          environmentId={environmentId}
          projectTitle={projectTitles.get(`${environmentId}:${modalCard.projectId}`)}
          busy={busyId === modalCard.id}
          onMutate={board.mutate}
          onOpenThread={openThread}
          onClose={() => setModalCardId(null)}
        />
      ) : null}
    </>
  );
}
