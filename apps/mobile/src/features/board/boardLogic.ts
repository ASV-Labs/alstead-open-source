import type {
  Agent,
  AgentBoardSnapshot,
  AgentId,
  AgentPermissionMode,
  AlsteadBoardSyncStatus,
  BoardCard,
  EnvironmentId,
  ModelSelection,
  ProjectId,
} from "@alstead/contracts";
import {
  AGENT_PERMISSION_MODE_DESCRIPTIONS,
  AGENT_PERMISSION_MODE_LABELS,
} from "@alstead/client-runtime/agent-templates";

export type BoardStatusTab = "waiting" | "doing" | "today" | "done";
export type BoardViewTab = "bots" | BoardStatusTab;

export const BOARD_STATUS_TABS: ReadonlyArray<{
  readonly key: BoardStatusTab;
  readonly label: string;
}> = [
  { key: "waiting", label: "Waiting" },
  { key: "doing", label: "Doing" },
  { key: "today", label: "Today" },
  { key: "done", label: "Done" },
];

export const BOARD_VIEW_TABS: ReadonlyArray<{
  readonly key: BoardViewTab;
  readonly label: string;
}> = [{ key: "bots", label: "By bot" }, ...BOARD_STATUS_TABS];

export const BOARD_PERMISSION_MODE_LABELS: Readonly<Record<AgentPermissionMode, string>> =
  AGENT_PERMISSION_MODE_LABELS;

export const BOARD_PERMISSION_MODE_DESCRIPTIONS: Readonly<Record<AgentPermissionMode, string>> =
  AGENT_PERMISSION_MODE_DESCRIPTIONS;

export type StatusLightTone = "working" | "waiting" | "failed" | "done" | "idle";

export interface StatusLightPresentation {
  readonly tone: StatusLightTone;
  /** Every card and agent surfaces its status in words alongside the status light dot. */
  readonly word: string;
  /** True neutral gray for idle, matching Workshop v1.2.3 & Alstead Online #251. */
  readonly dotColor: string;
}

export const STATUS_LIGHT_COLORS: Readonly<Record<StatusLightTone, string>> = {
  working: "#3B82F6", // blue — working (matches Workshop threadLightOf("working"))
  waiting: "#F59E0B", // amber — needs you / approval
  failed: "#EF4444", // red — failed / blocked
  done: "#10B981", // emerald green — done (matches Workshop threadLightOf("done"))
  idle: "#8E8E93", // true neutral gray — idle / asleep / queued
};

export function boardCardStatusLight(card: BoardCard): StatusLightPresentation {
  if (card.status === "waiting") {
    if (card.waitingOn?.type === "you") {
      if (card.waitingOn.reason === "failed") {
        return { tone: "failed", word: "Failed", dotColor: STATUS_LIGHT_COLORS.failed };
      }
      if (card.waitingOn.reason === "blocked") {
        return { tone: "failed", word: "Blocked", dotColor: STATUS_LIGHT_COLORS.failed };
      }
      if (card.waitingOn.reason === "review") {
        return { tone: "waiting", word: "Needs review", dotColor: STATUS_LIGHT_COLORS.waiting };
      }
      return { tone: "waiting", word: "Needs you", dotColor: STATUS_LIGHT_COLORS.waiting };
    }
    return { tone: "idle", word: "Waiting", dotColor: STATUS_LIGHT_COLORS.idle };
  }
  if (card.status === "doing") {
    return { tone: "working", word: "Working", dotColor: STATUS_LIGHT_COLORS.working };
  }
  if (card.status === "done") {
    return { tone: "done", word: "Done", dotColor: STATUS_LIGHT_COLORS.done };
  }
  return { tone: "idle", word: "Today", dotColor: STATUS_LIGHT_COLORS.idle };
}

export function agentStatusLight(
  agent: Agent,
  snapshot: AgentBoardSnapshot,
): StatusLightPresentation | null {
  if (agent.retired || agent.paused) return null;
  const mine = snapshot.cards.filter((card) => card.agentId === agent.id);
  const reasons = mine.flatMap((card) =>
    card.status === "waiting" && card.waitingOn?.type === "you" ? [card.waitingOn.reason] : [],
  );
  if (reasons.includes("failed") || reasons.includes("blocked")) {
    return { tone: "failed", word: "Failed", dotColor: STATUS_LIGHT_COLORS.failed };
  }
  if (reasons.length > 0) {
    return { tone: "waiting", word: "Needs you", dotColor: STATUS_LIGHT_COLORS.waiting };
  }
  if (mine.some((card) => card.status === "doing")) {
    return { tone: "working", word: "Working", dotColor: STATUS_LIGHT_COLORS.working };
  }
  return { tone: "idle", word: "Idle", dotColor: STATUS_LIGHT_COLORS.idle };
}

export function boardCardReasonLine(card: BoardCard, snapshot: AgentBoardSnapshot): string {
  const { agents, cards } = snapshot;
  const nameOf = (id: string | null) =>
    agents.find((agent) => agent.id === id)?.name ?? "another agent";

  if (card.status === "waiting") {
    const waitingOn = card.waitingOn;
    if (waitingOn?.type === "card") {
      const dependency = cards.find((item) => item.id === waitingOn.cardId);
      return `On ${nameOf(dependency?.agentId ?? null)} · waiting for their card`;
    }
    return `On you · ${waitingOn?.message || "needs a decision"}`;
  }
  if (card.status === "doing") return "Working now";
  if (card.status === "done") return "Done";
  if (card.agentId === null) return "Unassigned · give it to an agent";
  const agent = agents.find((item) => item.id === card.agentId);
  if (!agent) return "Assigned agent unavailable";
  if (agent.retired) return `${agent.name} is retired`;
  if (agent.paused) return `${agent.name} is paused`;
  if (cards.some((item) => item.agentId === agent.id && item.status === "doing")) {
    return `Queued behind ${agent.name}'s current card`;
  }
  return "Ready to start";
}

export function waitingOnYouCardCount(snapshot: AgentBoardSnapshot | null | undefined): number {
  if (!snapshot) return 0;
  let count = 0;
  for (const card of snapshot.cards) {
    if (card.status === "waiting" && card.waitingOn?.type === "you") {
      count += 1;
    }
  }
  return count;
}

function cardMatchesFilter(
  card: BoardCard,
  options: {
    readonly projectId?: ProjectId | null;
    readonly agentId?: string | null;
    readonly normalizedQuery: string;
  },
): boolean {
  if (card.status === "archived") return false;
  if (options.projectId && card.projectId !== options.projectId) return false;
  if (options.agentId && card.agentId !== options.agentId) return false;
  if (options.normalizedQuery.length > 0) {
    const haystack = `${card.title} ${card.doneWhen} ${card.notes}`.toLowerCase();
    if (!haystack.includes(options.normalizedQuery)) return false;
  }
  return true;
}

export function groupBoardCards(
  snapshot: AgentBoardSnapshot,
  options: {
    readonly projectId?: ProjectId | null;
    readonly agentId?: string | null;
    readonly query?: string;
  } = {},
): Record<BoardStatusTab, BoardCard[]> {
  const groups: Record<BoardStatusTab, BoardCard[]> = {
    waiting: [],
    doing: [],
    today: [],
    done: [],
  };
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";

  for (const card of snapshot.cards) {
    if (card.status === "archived") continue;
    if (
      !cardMatchesFilter(card, {
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        normalizedQuery,
      })
    ) {
      continue;
    }
    groups[card.status].push(card);
  }

  // Surface cards waiting on you before cards waiting on another agent.
  groups.waiting.sort((a, b) => {
    const aYou = a.waitingOn?.type === "you" ? 0 : 1;
    const bYou = b.waitingOn?.type === "you" ? 0 : 1;
    if (aYou !== bYou) return aYou - bYou;
    return a.updatedAt < b.updatedAt ? 1 : -1;
  });
  groups.done.sort((a, b) =>
    (a.completedAt ?? a.updatedAt) < (b.completedAt ?? b.updatedAt) ? 1 : -1,
  );
  return groups;
}

export interface AgentCardCounts {
  readonly total: number;
  readonly waitingOnYou: number;
  readonly waiting: number;
  readonly doing: number;
  readonly today: number;
  readonly done: number;
}

export function countAgentCards(
  agentId: AgentId | null,
  snapshot: AgentBoardSnapshot,
  options: {
    readonly projectId?: ProjectId | null;
    readonly query?: string;
  } = {},
): AgentCardCounts {
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  let total = 0;
  let waitingOnYou = 0;
  let waiting = 0;
  let doing = 0;
  let today = 0;
  let done = 0;

  for (const card of snapshot.cards) {
    if (card.status === "archived") continue;
    if (options.projectId && card.projectId !== options.projectId) continue;
    if (card.agentId !== agentId) continue;
    if (normalizedQuery.length > 0) {
      const haystack = `${card.title} ${card.doneWhen} ${card.notes}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) continue;
    }
    total += 1;
    if (card.status === "waiting") {
      waiting += 1;
      if (card.waitingOn?.type === "you") {
        waitingOnYou += 1;
      }
    } else if (card.status === "doing") {
      doing += 1;
    } else if (card.status === "today") {
      today += 1;
    } else if (card.status === "done") {
      done += 1;
    }
  }

  return { total, waitingOnYou, waiting, doing, today, done };
}

function cardPriorityWeight(card: BoardCard): number {
  if (card.status === "waiting" && card.waitingOn?.type === "you") {
    return card.waitingOn.reason === "failed" || card.waitingOn.reason === "blocked" ? 0 : 1;
  }
  if (card.status === "doing") return 2;
  if (card.status === "today") return 3;
  if (card.status === "waiting") return 4;
  return 5;
}

function compareCardsForBot(left: BoardCard, right: BoardCard): number {
  const weightDiff = cardPriorityWeight(left) - cardPriorityWeight(right);
  if (weightDiff !== 0) return weightDiff;
  const leftTime = left.completedAt ?? left.updatedAt;
  const rightTime = right.completedAt ?? right.updatedAt;
  return leftTime < rightTime ? 1 : leftTime > rightTime ? -1 : 0;
}

export interface BotCardGroup {
  readonly key: string;
  readonly agent: Agent | null;
  readonly light: StatusLightPresentation | null;
  readonly counts: AgentCardCounts;
  readonly cards: ReadonlyArray<BoardCard>;
}

/**
 * Groups every visible Board card underneath its owning bot (followed by an
 * Unassigned section when any unassigned cards exist). Bots needing attention
 * or currently working float first so the owner sees live activity at a glance.
 */
export function groupCardsByBot(
  snapshot: AgentBoardSnapshot,
  options: {
    readonly projectId?: ProjectId | null;
    readonly agentId?: AgentId | null;
    readonly query?: string;
    readonly includeEmptyAgents?: boolean;
  } = {},
): ReadonlyArray<BotCardGroup> {
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";
  const cardsByAgentId = new Map<AgentId | null, BoardCard[]>();

  for (const card of snapshot.cards) {
    if (
      !cardMatchesFilter(card, {
        ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        normalizedQuery,
      })
    ) {
      continue;
    }
    const existing = cardsByAgentId.get(card.agentId);
    if (existing) existing.push(card);
    else cardsByAgentId.set(card.agentId, [card]);
  }

  const activeAgents = snapshot.agents.filter((agent) => !agent.retired);
  const matchingAgents = options.agentId
    ? activeAgents.filter((agent) => agent.id === options.agentId)
    : activeAgents;

  const groups: BotCardGroup[] = [];
  for (const agent of matchingAgents) {
    const rawCards = cardsByAgentId.get(agent.id) ?? [];
    if (
      options.includeEmptyAgents === false &&
      rawCards.length === 0 &&
      normalizedQuery.length > 0
    ) {
      continue;
    }
    const sortedCards = [...rawCards].sort(compareCardsForBot);
    const counts = countAgentCards(agent.id, snapshot, {
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(options.query !== undefined ? { query: options.query } : {}),
    });
    const matchesAgentText =
      normalizedQuery.length === 0 ||
      `${agent.name} ${agent.job}`.toLowerCase().includes(normalizedQuery);
    if (normalizedQuery.length > 0 && sortedCards.length === 0 && !matchesAgentText) {
      continue;
    }
    groups.push({
      key: agent.id,
      agent,
      light: agentStatusLight(agent, snapshot),
      counts,
      cards: sortedCards,
    });
  }

  function lightPriority(group: BotCardGroup): number {
    return agentTonePriority(group.agent, group.light, group.counts.today);
  }
  groups.sort((left, right) => {
    const diff = lightPriority(left) - lightPriority(right);
    if (diff !== 0) return diff;
    return left.cards.length !== right.cards.length
      ? right.cards.length - left.cards.length
      : (left.agent?.name ?? "").localeCompare(right.agent?.name ?? "");
  });

  if (!options.agentId) {
    const unassignedCards = [...(cardsByAgentId.get(null) ?? [])].sort(compareCardsForBot);
    if (unassignedCards.length > 0) {
      groups.push({
        key: "__unassigned__",
        agent: null,
        light: null,
        counts: countAgentCards(null, snapshot, {
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
          ...(options.query !== undefined ? { query: options.query } : {}),
        }),
        cards: unassignedCards,
      });
    }
  }

  return groups;
}

export function pickDefaultBoardEnvironmentId(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isEnabled?: boolean;
    readonly connectionState?: string;
  }>,
  snapshotsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    {
      readonly snapshot?: AgentBoardSnapshot | null;
      readonly syncStatus?: AlsteadBoardSyncStatus | null;
    }
  >,
): EnvironmentId | null {
  if (environments.length === 0) return null;
  const connected = environments.filter(
    (entry) =>
      (entry.isEnabled ?? true) &&
      (entry.connectionState === undefined || entry.connectionState === "connected"),
  );
  const candidates = connected.length > 0 ? connected : environments;

  for (const entry of candidates) {
    const state = snapshotsByEnvironmentId.get(entry.environmentId);
    const hasActiveAgents = state?.snapshot?.agents.some((agent) => !agent.retired) ?? false;
    const hasOpenCards = state?.snapshot?.cards.some((card) => card.status !== "archived") ?? false;
    const hasOnlineCards = (state?.syncStatus?.alsteadCards.length ?? 0) > 0;
    if (hasActiveAgents || hasOpenCards || hasOnlineCards) {
      return entry.environmentId;
    }
  }

  return candidates[0]?.environmentId ?? null;
}

export function agentTonePriority(
  agent: Agent | null,
  light: StatusLightPresentation | null,
  todayCount: number,
): number {
  if (!agent || agent.paused) return 5;
  if (light?.tone === "failed") return 0;
  if (light?.tone === "waiting") return 1;
  if (light?.tone === "working") return 2;
  if (todayCount > 0) return 3;
  return 4;
}

export interface BoardBotSummaryItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly agent: Agent;
  readonly light: StatusLightPresentation | null;
  readonly counts: AgentCardCounts;
}

export function summarizeBoardBots(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly connectionState: string;
    readonly snapshot: AgentBoardSnapshot | null;
    readonly syncStatus: AlsteadBoardSyncStatus | null;
  }>,
): {
  readonly bots: ReadonlyArray<BoardBotSummaryItem>;
  readonly totalOpenCards: number;
  readonly totalWaitingCount: number;
} {
  const bots: BoardBotSummaryItem[] = [];
  let totalOpenCards = 0;
  let totalWaitingCount = 0;

  for (const entry of entries) {
    if (entry.connectionState !== "connected") continue;
    const snapshot = entry.snapshot;
    if (snapshot) {
      totalOpenCards += snapshot.cards.filter((card) => card.status !== "archived").length;
      totalWaitingCount += waitingOnYouCardCount(snapshot);
      for (const agent of snapshot.agents) {
        if (agent.retired) continue;
        bots.push({
          key: `${entry.environmentId}:${agent.id}`,
          environmentId: entry.environmentId,
          environmentLabel: entry.environmentLabel,
          agent,
          light: agentStatusLight(agent, snapshot),
          counts: countAgentCards(agent.id, snapshot),
        });
      }
    }
    if (entry.syncStatus?.configured) {
      totalOpenCards += entry.syncStatus.alsteadCards.length;
      totalWaitingCount += entry.syncStatus.alsteadCards.filter(
        (card) => card.status === "waiting_you",
      ).length;
    }
  }

  bots.sort((left, right) => {
    const diff =
      agentTonePriority(left.agent, left.light, left.counts.today) -
      agentTonePriority(right.agent, right.light, right.counts.today);
    if (diff !== 0) return diff;
    if (left.counts.total !== right.counts.total) {
      return right.counts.total - left.counts.total;
    }
    return left.agent.name.localeCompare(right.agent.name);
  });

  return { bots, totalOpenCards, totalWaitingCount };
}

export function formatAgentModelLabel(modelSelection: ModelSelection): string {
  const model = modelSelection.model.trim();
  if (!model) return String(modelSelection.instanceId);
  return model.length > 26 ? `${model.slice(0, 23)}...` : model;
}
