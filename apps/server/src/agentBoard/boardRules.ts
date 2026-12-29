import {
  AGENT_BOARD_MAX_BLOCKED,
  AGENT_BOARD_MAX_CHAIN_DEPTH,
  AGENT_BOARD_MAX_CHAT_CARDS_PER_DAY,
  AGENT_BOARD_MAX_CHAT_OPEN_CARDS,
  AGENT_BOARD_MAX_SENT_BACK,
  type Agent,
  type AgentId,
  type AgentPermissionMode,
  type BoardCard,
  type BoardCardId,
  type BoardCardRunStatus,
  type BoardProjectSetting,
  type BoardReadResult,
  type ProjectId,
  type ThreadId,
} from "@alstead/contracts";

/**
 * The board's rules, kept free of I/O so they can be tested directly.
 * AgentBoardService applies what these functions decide.
 */

export interface BoardState {
  readonly agents: ReadonlyArray<Agent>;
  readonly cards: ReadonlyArray<BoardCard>;
  readonly projectSettings: ReadonlyArray<BoardProjectSetting>;
}

const PERMISSION_MODE_RANK: Readonly<Record<AgentPermissionMode, number>> = {
  "approval-required": 0,
  auto: 1,
  "full-access": 2,
};

/** Monotonic minimum of two permission modes: approval-required < auto < full-access. */
export function minPermissionMode(
  a: AgentPermissionMode,
  b: AgentPermissionMode,
): AgentPermissionMode {
  return PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b;
}

/** Whether a child card is still active/pending rather than terminal (done/archived/failed/blocked). */
export function isPendingChildCard(card: BoardCard): boolean {
  if (card.status === "done" || card.status === "archived") return false;
  if (
    card.status === "waiting" &&
    card.waitingOn?.type === "you" &&
    (card.waitingOn.reason === "failed" || card.waitingOn.reason === "blocked")
  ) {
    return false;
  }
  return true;
}

/** Most specific wins: card, then project, then the agent's default. */
export function effectivePermissionMode(
  card: BoardCard,
  agent: Agent,
  projectSettings: ReadonlyArray<BoardProjectSetting>,
): AgentPermissionMode {
  if (card.permissionMode !== null) return card.permissionMode;
  const project = projectSettings.find((setting) => setting.projectId === card.projectId);
  return project?.permissionMode ?? agent.defaultPermissionMode;
}

const isActive = (agent: Agent) => !agent.paused && !agent.retired;

const byCreated = (a: BoardCard, b: BoardCard) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;

export interface DispatchPlan {
  /** Unassigned cards an idle auto-pickup agent takes. Applied before starts. */
  readonly pickups: ReadonlyArray<{ readonly cardId: BoardCardId; readonly agentId: AgentId }>;
  /** Cards to run now, at most one per agent. */
  readonly start: ReadonlyArray<BoardCard>;
  /** Supervised cards that must wait for the user's Start. */
  readonly awaitStart: ReadonlyArray<BoardCard>;
}

/**
 * Decides what the dispatcher does on one pass. An agent runs only when it
 * has a ready Today card and is not already on a card. Nothing here polls a
 * model; an empty board yields an empty plan.
 */
export function planDispatch(state: BoardState): DispatchPlan {
  const agentsById = new Map(state.agents.map((agent) => [agent.id, agent] as const));
  const busy = new Set<AgentId>();
  for (const card of state.cards) {
    if (card.status === "doing" && card.agentId !== null) busy.add(card.agentId);
  }

  const today = state.cards.filter((card) => card.status === "today").toSorted(byCreated);

  const pickups: Array<{ cardId: BoardCardId; agentId: AgentId }> = [];
  const assigned = new Map<BoardCardId, AgentId>();
  const claimed = new Set<AgentId>();
  const hasOwnReadyCard = (agentId: AgentId) =>
    today.some((card) => card.agentId === agentId && card.waitingOn === null);
  for (const card of today) {
    if (card.agentId !== null || card.waitingOn !== null) continue;
    const taker = state.agents
      .filter(
        (agent) =>
          isActive(agent) &&
          agent.autoPickup &&
          agent.projectIds.includes(card.projectId) &&
          !busy.has(agent.id) &&
          !claimed.has(agent.id) &&
          !hasOwnReadyCard(agent.id),
      )
      .toSorted((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
    if (taker === undefined) continue;
    pickups.push({ cardId: card.id, agentId: taker.id });
    assigned.set(card.id, taker.id);
    claimed.add(taker.id);
  }

  const start: BoardCard[] = [];
  const awaitStart: BoardCard[] = [];
  const starting = new Set<AgentId>();
  for (const card of today) {
    const agentId = card.agentId ?? assigned.get(card.id) ?? null;
    if (agentId === null || card.waitingOn !== null) continue;
    const agent = agentsById.get(agentId);
    if (agent === undefined || !isActive(agent)) continue;
    if (busy.has(agentId) || starting.has(agentId)) continue;
    const ready = { ...card, agentId };
    const mode = effectivePermissionMode(ready, agent, state.projectSettings);
    if (mode === "approval-required" && !card.startApproved) {
      awaitStart.push(ready);
      continue;
    }
    start.push(ready);
    starting.add(agentId);
  }
  return { pickups, start, awaitStart };
}

export type CardPatch = Partial<
  Pick<
    BoardCard,
    | "status"
    | "waitingOn"
    | "lastRunStatus"
    | "blockedCount"
    | "completedAt"
    | "startApproved"
    | "sentBackCount"
    | "notes"
  >
>;

/** Where a card goes when its thread's run ends. */
export function outcomeForRun(
  card: BoardCard,
  mode: AgentPermissionMode,
  runStatus: BoardCardRunStatus,
  nowIso: string,
  customFailureMessage?: string,
): CardPatch {
  if (runStatus === "completed") {
    if (mode === "full-access") {
      return { status: "done", waitingOn: null, lastRunStatus: runStatus, completedAt: nowIso };
    }
    return {
      status: "waiting",
      waitingOn: {
        type: "you",
        reason: "review",
        message: "Finished. Read it and accept or send it back.",
      },
      lastRunStatus: runStatus,
    };
  }
  const blockedCount = card.blockedCount + 1;
  return {
    status: "waiting",
    waitingOn: {
      type: "you",
      reason: blockedCount >= AGENT_BOARD_MAX_BLOCKED ? "blocked" : "failed",
      message:
        customFailureMessage ??
        (runStatus === "cancelled" || runStatus === "interrupted"
          ? "The run was stopped before the card was done."
          : blockedCount >= AGENT_BOARD_MAX_BLOCKED
            ? "This card has failed twice. Decide what happens next."
            : "The run ended without finishing the card. Try again or give it to another agent."),
    },
    lastRunStatus: runStatus,
    blockedCount,
  };
}

/**
 * Collects all descendant cards of `rootCardId` in depth-first post-order
 * (deepest children before their parents) so cancellation cascades bottom-up.
 */
export function collectDescendantCardsDepthFirst(
  rootCardId: BoardCardId,
  cards: ReadonlyArray<BoardCard>,
): ReadonlyArray<BoardCard> {
  const childrenByParent = new Map<BoardCardId, BoardCard[]>();
  for (const card of cards) {
    if (card.parentCardId === null) continue;
    const list = childrenByParent.get(card.parentCardId);
    if (list === undefined) childrenByParent.set(card.parentCardId, [card]);
    else list.push(card);
  }
  for (const list of childrenByParent.values()) {
    list.sort(byCreated);
  }
  const result: BoardCard[] = [];
  const visited = new Set<BoardCardId>([rootCardId]);
  const visit = (parentId: BoardCardId) => {
    const children = childrenByParent.get(parentId);
    if (children === undefined) return;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      visit(child.id);
      result.push(child);
    }
  };
  visit(rootCardId);
  return result;
}

/**
 * Whether a thread-launch failure indicates the project directory is not a Git
 * repository or has no commits yet (unborn HEAD), so the board should fall back
 * cleanly to launching in the project root directory.
 *
 * Intentionally does NOT match transient git lock, disk-full, or permission errors
 * so worktree isolation is never silently dropped on recoverable git failures.
 */
export function isWorktreeFallbackError(error: unknown): boolean {
  let causeText = "";
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record._tag === "ThreadLaunchBaseRefError") {
      return true;
    }
    const inner = record.cause;
    if (inner instanceof Error) {
      causeText = `${inner.message} ${String(inner.cause ?? "")}`;
    } else if (inner !== undefined) {
      causeText = String(inner);
    }
  }
  const text = `${error instanceof Error ? error.message : String(error)} ${causeText}`;
  return (
    /not a git repository/i.test(text) ||
    /does not resolve to a commit/i.test(text) ||
    /invalid reference:\s*head/i.test(text) ||
    /ambiguous argument ['"]?head['"]?/i.test(text) ||
    /needed a single revision/i.test(text)
  );
}

export type RuleResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

/** Agent ids already in the chain above `card`, including its own agent. */
export function chainAgentIds(
  card: BoardCard,
  cards: ReadonlyArray<BoardCard>,
): ReadonlySet<AgentId> {
  const byId = new Map(cards.map((c) => [c.id, c] as const));
  const seen = new Set<AgentId>();
  let current: BoardCard | undefined = card;
  let guard = 0;
  while (current !== undefined && guard < 16) {
    if (current.agentId !== null) seen.add(current.agentId);
    current = current.parentCardId === null ? undefined : byId.get(current.parentCardId);
    guard += 1;
  }
  return seen;
}

/** Checks an agent-to-agent request before a child card is filed. */
export function validateFileCard(input: {
  readonly fromCard: BoardCard;
  readonly forAgentName: string;
  readonly state: BoardState;
}): RuleResult<Agent> {
  const { fromCard, state } = input;
  const canFileChild =
    fromCard.agentId !== null &&
    (fromCard.status === "doing" ||
      (fromCard.status === "waiting" && fromCard.waitingOn?.type === "card"));
  if (!canFileChild) {
    return { ok: false, message: "Only a card that is running can ask another agent for help." };
  }
  if (fromCard.chainDepth + 1 > AGENT_BOARD_MAX_CHAIN_DEPTH) {
    return {
      ok: false,
      message: `Cards can only be handed on ${AGENT_BOARD_MAX_CHAIN_DEPTH} times.`,
    };
  }
  const name = input.forAgentName.trim().toLowerCase();
  const target = state.agents.find(
    (agent) => !agent.retired && agent.name.trim().toLowerCase() === name,
  );
  if (target === undefined) return { ok: false, message: `No agent named ${input.forAgentName}.` };
  if (target.id === fromCard.agentId) {
    return { ok: false, message: "An agent can't file a card for itself." };
  }
  if (chainAgentIds(fromCard, state.cards).has(target.id)) {
    return { ok: false, message: `${target.name} is already working on this chain.` };
  }
  if (!target.projectIds.includes(fromCard.projectId)) {
    return { ok: false, message: `${target.name} isn't on this project.` };
  }
  return { ok: true, value: target };
}

export function validateSendBack(card: BoardCard): RuleResult<number> {
  if (card.status !== "waiting" || card.waitingOn?.type !== "you") {
    return { ok: false, message: "Only a card waiting on you can be sent back." };
  }
  if (card.sentBackCount >= AGENT_BOARD_MAX_SENT_BACK) {
    return {
      ok: false,
      message: `This card was already sent back ${AGENT_BOARD_MAX_SENT_BACK} times. Accept it, edit it, or give it to another agent.`,
    };
  }
  return { ok: true, value: card.sentBackCount + 1 };
}

/** The message a card's thread starts with. */
export function cardPrompt(input: {
  readonly agent: Agent;
  readonly card: BoardCard;
  readonly finishedChildren: ReadonlyArray<{
    readonly card: BoardCard;
    readonly agentName: string;
  }>;
}): string {
  const { agent, card } = input;
  const lines = [
    `You are ${agent.name} (${agent.job}), an agent on this Workshop board.`,
    agent.instructions.trim().length > 0
      ? `Standing instructions:\n${agent.instructions.trim()}`
      : null,
    `Card: ${card.title}`,
    `Done when: ${card.doneWhen}`,
    card.notes.trim().length > 0 ? `Notes:\n${card.notes.trim()}` : null,
  ];
  if (input.finishedChildren.length > 0) {
    lines.push(
      "Cards you were waiting on are done. Read their threads with alstead_thread_read before continuing:\n" +
        input.finishedChildren
          .map(
            ({ card: child, agentName }) =>
              `- ${agentName}: "${child.title}" (thread ${child.threadId ?? "unknown"})`,
          )
          .join("\n"),
    );
  }
  lines.push(
    "Work until the done-when is met, then reply with the deliverable. If another agent on the board is better suited to a prerequisite, use the board_file_card tool instead of messaging them; this card will wait until theirs is done.",
  );
  return lines.filter((line): line is string => line !== null).join("\n\n");
}

/** The agent and project a thread is the chat for, if it is one. */
export function findAgentChat(
  state: BoardState,
  threadId: ThreadId,
): { readonly agent: Agent; readonly projectId: ProjectId } | undefined {
  for (const agent of state.agents) {
    if (agent.retired) continue;
    const chat = agent.chats?.find((entry) => entry.threadId === threadId);
    if (chat !== undefined) return { agent, projectId: chat.projectId };
  }
  return undefined;
}

/**
 * Whether an agent's chat may hand a card to another agent. A chat can wake itself (its cards
 * report back when they finish), so the open and daily caps are what stop a runaway.
 */
export function validateAssignFromChat(input: {
  readonly chatAgent: Agent;
  readonly chatThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly forAgentName: string;
  readonly state: BoardState;
  /** ISO time 24 hours ago. */
  readonly dayAgo: string;
  /** Optional authoritative DB count of cards filed from this chat in the last 24h (including archived). */
  readonly dailyFiledCount?: number;
}): RuleResult<Agent> {
  const { chatAgent, state } = input;
  const name = input.forAgentName.trim().toLowerCase();
  const target = state.agents.find(
    (agent) => !agent.retired && agent.name.trim().toLowerCase() === name,
  );
  if (target === undefined) return { ok: false, message: `No agent named ${input.forAgentName}.` };
  if (target.id === chatAgent.id) {
    return { ok: false, message: "An agent can't file a card for itself." };
  }
  if (!target.projectIds.includes(input.projectId)) {
    return { ok: false, message: `${target.name} isn't on this project.` };
  }
  const fromChat = state.cards.filter((card) => card.reportToThreadId === input.chatThreadId);
  const open = fromChat.filter((card) => card.status !== "done" && card.status !== "archived");
  if (open.length >= AGENT_BOARD_MAX_CHAT_OPEN_CARDS) {
    return {
      ok: false,
      message: `This chat already has ${AGENT_BOARD_MAX_CHAT_OPEN_CARDS} unfinished cards out. Wait for some to finish.`,
    };
  }
  const dailyCount =
    input.dailyFiledCount ?? fromChat.filter((card) => card.createdAt >= input.dayAgo).length;
  if (dailyCount >= AGENT_BOARD_MAX_CHAT_CARDS_PER_DAY) {
    return {
      ok: false,
      message: `This chat has filed ${AGENT_BOARD_MAX_CHAT_CARDS_PER_DAY} cards in the last day. Ask the owner before filing more.`,
    };
  }
  return { ok: true, value: target };
}

const waitingText = (card: BoardCard, state: BoardState): string | null => {
  const waitingOn = card.waitingOn;
  if (waitingOn === null) return null;
  if (waitingOn.type === "you") return `the owner (${waitingOn.reason}): ${waitingOn.message}`;
  const other = state.cards.find((candidate) => candidate.id === waitingOn.cardId);
  return `another card: "${other?.title ?? "unknown"}"`;
};

/** One project's agents and cards, as an agent reads them. Archived cards are left out. */
export function readBoardForProject(state: BoardState, projectId: ProjectId): BoardReadResult {
  const nameOf = (agentId: AgentId | null) =>
    agentId === null ? null : (state.agents.find((agent) => agent.id === agentId)?.name ?? null);
  const cards = state.cards
    .filter((card) => card.projectId === projectId && card.status !== "archived")
    .toSorted(byCreated);
  return {
    agents: state.agents
      .filter((agent) => !agent.retired && agent.projectIds.includes(projectId))
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((agent) => {
        const running = state.cards.find(
          (card) => card.agentId === agent.id && card.status === "doing",
        );
        return {
          name: agent.name,
          job: agent.job,
          state: agent.paused ? "paused" : running === undefined ? "idle" : "working",
          workingOn: running?.title ?? null,
        };
      }),
    cards: cards.map((card) => ({
      title: card.title,
      doneWhen: card.doneWhen,
      status: card.status,
      agent: nameOf(card.agentId),
      waitingOn: waitingText(card, state),
      threadId: card.threadId,
      lastRunStatus: card.lastRunStatus,
    })),
  };
}

/** The first message of an agent's chat: who it is, and how it works from a chat. */
export function chatPrompt(input: { readonly agent: Agent }): string {
  const { agent } = input;
  const lines = [
    `You are ${agent.name} (${agent.job}), an agent on this Workshop board. This thread is your chat with the owner about this project.`,
    agent.instructions.trim().length > 0
      ? `Standing instructions:\n${agent.instructions.trim()}`
      : null,
    [
      "How to work from this chat:",
      "- board_read shows this project's agents and cards. Use it before you answer a question about status.",
      "- board_assign_card hands a card to another agent. Give each card one owner and a done-when someone can check. Cards for different agents run at the same time. You never message another agent; a card is the only way to hand work on.",
      "- When a card you handed out finishes, you get a message here with its thread. Read it with alstead_thread_read, then tell the owner the result in a few lines: what was done, what was tested, and what needs their decision.",
      "- Don't hand out new cards after a report unless the owner's request already covers them. Ask first.",
    ].join("\n"),
    "Start now: call board_read and tell the owner in a few lines what is on the board and what needs them.",
  ];
  return lines.filter((line): line is string => line !== null).join("\n\n");
}

/** What an agent's chat is told when a card it handed out finishes. */
export function chatReport(input: {
  readonly card: BoardCard;
  readonly agentName: string;
}): string {
  const { card } = input;
  const outcome =
    card.status === "done"
      ? "is done"
      : card.waitingOn?.type === "you" && card.waitingOn.reason === "review"
        ? "finished and is waiting for the owner's review"
        : card.waitingOn?.type === "you"
          ? `stopped and needs the owner (${card.waitingOn.reason}): ${card.waitingOn.message}`
          : "stopped";
  return [
    `Board: ${input.agentName}'s card "${card.title}" ${outcome}.`,
    `Done when: ${card.doneWhen}`,
    `Thread: ${card.threadId ?? "unknown"}`,
    "Read the thread with alstead_thread_read and tell the owner the result in a few lines. Don't hand out new cards unless the owner's request already covers them.",
  ].join("\n");
}
