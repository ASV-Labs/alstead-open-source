import type {
  Agent,
  AgentBoardSnapshot,
  AgentFaceShape,
  AgentPermissionMode,
  BoardCard,
  ProjectId,
} from "@t3tools/contracts";
import { threadLightOf, type ThreadLight } from "@t3tools/client-runtime/state/thread-light";

export const PERMISSION_MODE_LABELS: Record<AgentPermissionMode, string> = {
  "approval-required": "Supervised",
  auto: "Auto",
  "full-access": "Full access",
};

export const PERMISSION_MODE_DESCRIPTIONS: Record<AgentPermissionMode, string> = {
  "approval-required": "Asks before every action. You review every finished card.",
  auto: "Routine actions go ahead, new ones ask. You review finished cards.",
  "full-access": "Runs to its done-when without asking, inside its permissions and limits.",
};

export const FACE_PATHS: Record<AgentFaceShape, string> = {
  blob: "M24 4c11 0 20 8 20 19s-7 21-20 21S4 34 4 23 13 4 24 4z",
  square: "M14 6h20c5 0 8 3 8 8v20c0 5-3 8-8 8H14c-5 0-8-3-8-8V14c0-5 3-8 8-8z",
  drop: "M24 4c8 8 18 15 18 25a18 18 0 0 1-36 0C6 19 16 12 24 4z",
  peak: "M24 6c3 0 5 2 7 5l11 20c3 6 0 11-7 11H13c-7 0-10-5-7-11l11-20c2-3 4-5 7-5z",
};

export type BoardColumnKey = "today" | "doing" | "waiting" | "done";
export const BOARD_COLUMNS: ReadonlyArray<{
  readonly key: BoardColumnKey;
  readonly title: string;
}> = [
  { key: "today", title: "Today" },
  { key: "doing", title: "Doing" },
  { key: "waiting", title: "Waiting" },
  { key: "done", title: "Done" },
];

export function boardColumns(
  snapshot: AgentBoardSnapshot,
  projectId: ProjectId | null,
): Record<BoardColumnKey, BoardCard[]> {
  const columns: Record<BoardColumnKey, BoardCard[]> = {
    today: [],
    doing: [],
    waiting: [],
    done: [],
  };
  for (const card of snapshot.cards) {
    if (projectId !== null && card.projectId !== projectId) continue;
    if (card.status === "archived") continue;
    columns[card.status].push(card);
  }
  columns.done.sort((a, b) =>
    (a.completedAt ?? a.updatedAt) < (b.completedAt ?? b.updatedAt) ? 1 : -1,
  );
  return columns;
}

const agentName = (agents: ReadonlyArray<Agent>, id: string | null) =>
  agents.find((agent) => agent.id === id)?.name ?? "another agent";

/** The one grey line under a card that says why it is where it is. */
export function cardStatusLine(card: BoardCard, snapshot: AgentBoardSnapshot): string {
  const { agents, cards } = snapshot;
  if (card.status === "waiting") {
    if (card.waitingOn?.type === "card") {
      const child = cards.find((c) => c.id === (card.waitingOn as { cardId: string }).cardId);
      return `On ${agentName(agents, child?.agentId ?? null)} · waiting for their card`;
    }
    return `On you · ${card.waitingOn?.message ?? "needs a decision"}`;
  }
  if (card.status === "doing") return "Working";
  if (card.status === "done") return card.lastRunStatus === null ? "Done" : "Done";
  if (card.agentId === null) return "Unassigned · give it to an agent";
  const agent = agents.find((a) => a.id === card.agentId);
  if (agent === undefined) return "Its agent is gone · give it to another";
  if (agent.retired) return `${agent.name} is retired · give it to another`;
  if (agent.paused) return `${agent.name} is paused`;
  if (cards.some((c) => c.agentId === agent.id && c.status === "doing")) {
    return `Waiting for ${agent.name} to finish the current card`;
  }
  return "Starting";
}

/** The status shown under an agent's face in the strip. */
/**
 * An agent's light on the Board, by the same rules and colors as thread lights:
 * what needs you comes first (red when a card failed), then work in progress.
 * Paused and retired agents have no light.
 */
export function agentStatus(
  agent: Agent,
  snapshot: AgentBoardSnapshot,
): {
  readonly label: string;
  readonly light: ThreadLight | null;
} {
  if (agent.retired) return { label: "Retired", light: null };
  if (agent.paused) return { label: "Paused", light: null };
  const mine = snapshot.cards.filter((card) => card.agentId === agent.id);
  const waitingOnYou = mine.flatMap((card) =>
    card.status === "waiting" && card.waitingOn?.type === "you" ? [card.waitingOn.reason] : [],
  );
  if (waitingOnYou.includes("failed")) {
    return { label: "Failed", light: threadLightOf("failed") };
  }
  if (waitingOnYou.length > 0) {
    return { label: "Needs you", light: threadLightOf("approval") };
  }
  if (mine.some((card) => card.status === "doing")) {
    return { label: "Working", light: threadLightOf("working") };
  }
  return { label: "Asleep", light: threadLightOf("idle") };
}
