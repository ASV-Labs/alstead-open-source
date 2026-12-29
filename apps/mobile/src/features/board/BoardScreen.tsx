import { AGENT_TEMPLATES, FEATURED_TEMPLATE_KEYS } from "@alstead/client-runtime/agent-templates";
import type {
  Agent,
  AgentId,
  AgentPermissionMode,
  BoardCard,
  BoardCardId,
  EnvironmentId,
  ThreadId,
} from "@alstead/contracts";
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
import { BoardFilterDropdowns } from "./BoardFilterDropdowns";
import { BotCard } from "./BotCard";
import { BotDetailContent, BotDetailModalSheet } from "./BotDetailContent";
import { HireBotSheet } from "./HireBotSheet";
import { NewBoardCardForm } from "./NewBoardCardForm";
import {
  BOARD_PERMISSION_MODE_LABELS,
  BOARD_VIEW_TABS,
  STATUS_LIGHT_COLORS,
  agentStatusLight,
  boardCardStatusLight,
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
    readonly showAllTemplates?: boolean;
  }>({ open: false });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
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
      {/* Cascading System -> Project Dropdown Filters */}
      <BoardFilterDropdowns
        systems={environments}
        selectedEnvironmentId={environmentId}
        activeEnvironmentLabel={
          environments.find((env) => env.environmentId === environmentId)?.environmentLabel ??
          "This system"
        }
        projects={projects}
        selectedProjectId={selectedProjectId}
        compact={Boolean(props.sidebar)}
        onSelectSystem={(nextEnvironmentId) => {
          setSelectedEnvironmentId(nextEnvironmentId);
          setSelectedProjectId(null);
          setSelectedAgentFilterId(null);
          setInspection({ kind: "overview" });
        }}
        onSelectProject={(nextProjectId) => {
          setSelectedProjectId(nextProjectId);
        }}
      />

      {selectedProjectId !== null ? (
        <View className="flex-row items-center">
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
        </View>
      ) : null}

      {/* Bots Header & Action Bar */}
      {props.sidebar ? (
        <View className="flex-row items-center justify-between gap-2">
          <Text className="text-xs font-t3-bold uppercase tracking-wide text-foreground-muted">
            Roster ({activeAgents.length})
          </Text>
          <View className="flex-row items-center gap-1.5">
            <Pressable
              accessibilityRole="button"
              onPress={() => setHireState({ open: true })}
              className="min-h-9 flex-row items-center gap-1 rounded-full bg-primary px-3 py-1.5 active:opacity-75"
            >
              <SymbolView name="plus" size={11} tintColorClassName="accent-primary-foreground" />
              <Text className="text-2xs font-t3-bold text-primary-foreground">Hire</Text>
            </Pressable>
            {projects.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  setComposerOpenForBot((current) => (current === undefined ? null : undefined))
                }
                className="min-h-9 items-center justify-center rounded-full bg-subtle px-3 py-1.5 active:opacity-75"
              >
                <Text className="text-2xs font-t3-medium text-foreground">
                  {composerOpenForBot !== undefined ? "Close" : "+ Card"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : (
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
      )}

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

      {/* View Mode Dropdown: vertical menu matching System & Project (zero horizontal scroll, zero truncation) */}
      {(() => {
        const viewCounts: Record<(typeof BOARD_VIEW_TABS)[number]["key"], number> = {
          bots: groupedByBot.reduce((sum, group) => sum + group.cards.length, 0),
          waiting: groupedByStatus.waiting.length,
          doing: groupedByStatus.doing.length,
          today: groupedByStatus.today.length,
          done: groupedByStatus.done.length,
        };
        const viewDotColors: Record<(typeof BOARD_VIEW_TABS)[number]["key"], string> = {
          bots: STATUS_LIGHT_COLORS.working,
          waiting: STATUS_LIGHT_COLORS.waiting,
          doing: STATUS_LIGHT_COLORS.working,
          today: STATUS_LIGHT_COLORS.idle,
          done: STATUS_LIGHT_COLORS.done,
        };
        const activeTabMeta = BOARD_VIEW_TABS.find((t) => t.key === viewTab) ?? BOARD_VIEW_TABS[0]!;
        const activeCount = viewCounts[activeTabMeta.key];
        return (
          <View className="gap-2">
            <View>
              <Text className="mb-1 text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                View
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`View: ${activeTabMeta.label} (${activeCount})`}
                accessibilityState={{ expanded: viewMenuOpen }}
                onPress={() => {
                  void Haptics.selectionAsync();
                  setViewMenuOpen((open) => !open);
                }}
                className={cn(
                  "min-h-11 flex-row items-center justify-between gap-2 rounded-xl border px-3 py-2 active:opacity-80",
                  viewMenuOpen ? "border-primary bg-subtle" : "border-border bg-card",
                )}
              >
                <View className="min-w-0 flex-1 flex-row items-center gap-2">
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 999,
                      backgroundColor: viewDotColors[activeTabMeta.key],
                    }}
                  />
                  <Text className="flex-1 text-xs font-t3-bold text-foreground" numberOfLines={1}>
                    {activeTabMeta.key === "bots"
                      ? `${activeTabMeta.label} · ${activeCount} ${activeCount === 1 ? "card" : "cards"}`
                      : `${activeTabMeta.label} (${activeCount})`}
                  </Text>
                  {viewTab !== "waiting" && viewCounts.waiting > 0 ? (
                    <View className="rounded-full bg-warning-surface px-2 py-0.5">
                      <Text className="text-3xs font-t3-bold text-warning-foreground">
                        {viewCounts.waiting} waiting
                      </Text>
                    </View>
                  ) : null}
                </View>
                <SymbolView
                  name={viewMenuOpen ? "chevron.up" : "chevron.down"}
                  size={13}
                  tintColorClassName="accent-foreground-muted"
                />
              </Pressable>
            </View>

            {viewMenuOpen ? (
              <View className="overflow-hidden rounded-2xl border border-border bg-card p-1.5">
                {BOARD_VIEW_TABS.map((tab) => {
                  const active = viewTab === tab.key;
                  const count = viewCounts[tab.key];
                  return (
                    <Pressable
                      key={tab.key}
                      accessibilityRole="menuitem"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        setViewTab(tab.key);
                        setViewMenuOpen(false);
                      }}
                      className={cn(
                        "min-h-11 flex-row items-center justify-between gap-2 rounded-xl px-3 py-2 active:opacity-80",
                        active ? "bg-primary" : "bg-transparent",
                      )}
                    >
                      <View className="flex-row items-center gap-2">
                        <View
                          className={active ? "bg-primary-foreground" : undefined}
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 999,
                            ...(active ? {} : { backgroundColor: viewDotColors[tab.key] }),
                          }}
                        />
                        <Text
                          className={cn(
                            "text-xs font-t3-bold",
                            active ? "text-primary-foreground" : "text-foreground",
                          )}
                        >
                          {tab.label}
                        </Text>
                      </View>
                      <View className="flex-row items-center gap-2">
                        <Text
                          className={cn(
                            "text-xs font-t3-medium tabular-nums",
                            active ? "text-primary-foreground" : "text-foreground-muted",
                          )}
                        >
                          {count}
                        </Text>
                        {active ? (
                          <SymbolView
                            name="checkmark"
                            size={13}
                            tintColorClassName="accent-primary-foreground"
                          />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })()}

      {/* Empty Team Onboarding Card when 0 active bots — vertical list so full bot details read clearly */}
      {activeAgents.length === 0 ? (
        <View className="gap-3 rounded-2xl border border-dashed border-border bg-card p-4">
          <View className="gap-0.5">
            <Text className="text-sm font-t3-bold text-foreground">No bots hired yet</Text>
            <Text className="text-xs text-foreground-muted">
              Pick a specialist below — each bot gets its own face, brain, and cards.
            </Text>
          </View>
          <View className="gap-2">
            {featuredTemplates.map((template) => (
              <Pressable
                key={template.key}
                accessibilityRole="button"
                onPress={() => {
                  void Haptics.selectionAsync();
                  setHireState({ open: true, templateKey: template.key });
                }}
                className="flex-row items-start gap-3 rounded-2xl border border-border bg-screen p-3.5 active:opacity-80"
              >
                <AgentFace face={template.face} size={34} />
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row items-center justify-between gap-2">
                    <Text className="flex-1 text-sm font-t3-bold text-foreground" numberOfLines={1}>
                      {template.name} · {template.role}
                    </Text>
                    <View className="rounded-full bg-subtle px-2 py-0.5">
                      <Text className="text-2xs font-t3-medium text-foreground-muted">
                        {BOARD_PERMISSION_MODE_LABELS[template.mode]}
                      </Text>
                    </View>
                  </View>
                  <Text className="text-xs text-foreground-muted">{template.description}</Text>
                </View>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => setHireState({ open: true, showAllTemplates: true })}
            className="min-h-11 items-center justify-center rounded-full bg-primary py-2.5 active:opacity-75"
          >
            <Text className="text-xs font-t3-bold text-primary-foreground">
              Browse all {AGENT_TEMPLATES.length} templates
            </Text>
          </Pressable>
        </View>
      ) : viewTab !== "bots" ? (
        /* Wrapped Bots Filter Strip when in Waiting / Doing / Today / Done view */
        <View className="flex-row flex-wrap gap-2 py-0.5">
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
        </View>
      ) : null}

      {/* Main Content: Sidebar compact Master Roster Rail OR Compact-Phone full Bot Cards + Cards */}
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
        ) : props.sidebar ? (
          /* Unfolded Master Rail: compact scannable Bot Roster + Needs-You Queue (zero duplication with right detail pane) */
          <View className="gap-3">
            <View className="gap-1.5">
              {groupedByBot
                .filter((group) => group.agent !== null)
                .map((group) => {
                  const agent = group.agent!;
                  const selected = inspection.kind === "bot" && inspection.agentId === agent.id;
                  const statusWord = group.light?.word ?? (agent.paused ? "Paused" : "Idle");
                  return (
                    <Pressable
                      key={group.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => selectBot(agent)}
                      className={cn(
                        "flex-row items-center gap-2.5 rounded-2xl border px-3 py-2.5 active:opacity-80",
                        selected ? "border-primary bg-subtle" : "border-border bg-card",
                      )}
                    >
                      <AgentFace
                        face={agent.face}
                        size={34}
                        statusDotColor={group.light?.dotColor ?? STATUS_LIGHT_COLORS.idle}
                      />
                      <View className="min-w-0 flex-1 gap-0.5">
                        <View className="flex-row items-center justify-between gap-1.5">
                          <Text
                            className="flex-1 text-sm font-t3-bold text-foreground"
                            numberOfLines={1}
                          >
                            {agent.name}
                          </Text>
                          {group.counts.waitingOnYou > 0 ? (
                            <View className="rounded-full bg-warning-surface px-2 py-0.5">
                              <Text className="text-3xs font-t3-bold text-warning-foreground">
                                {group.counts.waitingOnYou} waiting
                              </Text>
                            </View>
                          ) : (
                            <Text className="text-3xs font-t3-medium text-foreground-muted">
                              {statusWord}
                            </Text>
                          )}
                        </View>
                        <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                          {agent.job}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
            </View>

            {groupedByStatus.waiting.length > 0 ? (
              <View className="gap-1.5 pt-1">
                <Text className="px-1 text-2xs font-t3-bold uppercase tracking-wide text-foreground-muted">
                  Needs you ({groupedByStatus.waiting.length})
                </Text>
                {groupedByStatus.waiting.map((card) => {
                  const selected = inspection.kind === "card" && inspection.cardId === card.id;
                  const agent = card.agentId
                    ? board.snapshot.agents.find((a) => a.id === card.agentId)
                    : null;
                  return (
                    <Pressable
                      key={card.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => selectCard(card)}
                      className={cn(
                        "rounded-xl border px-3 py-2.5 active:opacity-80",
                        selected ? "border-primary bg-subtle" : "border-border bg-card",
                      )}
                    >
                      <View className="flex-row items-center gap-2">
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 999,
                            backgroundColor: boardCardStatusLight(card).dotColor,
                          }}
                        />
                        <Text
                          className="flex-1 text-xs font-t3-bold text-foreground"
                          numberOfLines={1}
                        >
                          {card.title}
                        </Text>
                      </View>
                      <Text
                        className="mt-0.5 pl-4 text-2xs text-foreground-muted"
                        numberOfLines={1}
                      >
                        {agent ? agent.name : "Unassigned"}
                        {projectTitles.get(`${environmentId}:${card.projectId}`)
                          ? ` · ${projectTitles.get(`${environmentId}:${card.projectId}`)}`
                          : ""}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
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
                      showTwoPaneBoard &&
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
          initialShowAllTemplates={hireState.showAllTemplates}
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
