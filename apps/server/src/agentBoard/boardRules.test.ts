import { describe, expect, it } from "@effect/vitest";
import {
  AgentId,
  BoardCardId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type Agent,
  type BoardCard,
} from "@alstead/contracts";

import {
  cardPrompt,
  collectDescendantCardsDepthFirst,
  effectivePermissionMode,
  isPendingChildCard,
  isWorktreeFallbackError,
  minPermissionMode,
  outcomeForRun,
  planDispatch,
  validateAssignFromChat,
  validateFileCard,
  validateSendBack,
} from "./boardRules.ts";

const project = ProjectId.make("project-alpha");
const otherProject = ProjectId.make("project-other");

const agent = (name: string, overrides: Partial<Agent> = {}): Agent => ({
  id: AgentId.make(`agent-${name.toLowerCase()}`),
  name,
  job: `${name}'s job`,
  instructions: "",
  face: { shape: "blob", color: "#3fae96" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  defaultPermissionMode: "auto",
  projectIds: [project],
  autoPickup: false,
  paused: false,
  retired: false,
  templateKey: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
});

let seq = 0;
const card = (overrides: Partial<BoardCard> = {}): BoardCard => {
  seq += 1;
  return {
    id: BoardCardId.make(`card-${seq}`),
    projectId: project,
    title: `Card ${seq}`,
    doneWhen: "it is done",
    notes: "",
    agentId: null,
    status: "today",
    waitingOn: null,
    permissionMode: null,
    startApproved: false,
    parentCardId: null,
    chainDepth: 0,
    sentBackCount: 0,
    blockedCount: 0,
    threadId: null,
    lastRunStatus: null,
    filedBy: { type: "user" },
    createdAt: `2026-12-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
    updatedAt: "2026-12-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
};

const mira = agent("Mira");
const theo = agent("Theo");

describe("planDispatch", () => {
  it("does nothing on an empty board", () => {
    expect(planDispatch({ agents: [mira, theo], cards: [], projectSettings: [] })).toEqual({
      pickups: [],
      start: [],
      awaitStart: [],
    });
  });

  it("starts one ready card per idle agent, oldest first", () => {
    const first = card({ agentId: mira.id });
    const second = card({ agentId: mira.id });
    const theirs = card({ agentId: theo.id });
    const plan = planDispatch({
      agents: [mira, theo],
      cards: [second, theirs, first],
      projectSettings: [],
    });
    expect(plan.start.map((c) => c.id)).toEqual([first.id, theirs.id]);
  });

  it("never starts a card for an agent already on a card", () => {
    const running = card({ agentId: mira.id, status: "doing" });
    const queued = card({ agentId: mira.id });
    const plan = planDispatch({ agents: [mira], cards: [running, queued], projectSettings: [] });
    expect(plan.start).toEqual([]);
  });

  it("skips paused and retired agents and cards that are waiting", () => {
    const paused = agent("Paused", { paused: true });
    const retired = agent("Gone", { retired: true });
    const plan = planDispatch({
      agents: [paused, retired, mira],
      cards: [
        card({ agentId: paused.id }),
        card({ agentId: retired.id }),
        card({ agentId: mira.id, waitingOn: { type: "card", cardId: BoardCardId.make("x") } }),
      ],
      projectSettings: [],
    });
    expect(plan.start).toEqual([]);
  });

  it("holds Supervised cards until the user starts them", () => {
    const supervised = card({ agentId: mira.id, permissionMode: "approval-required" });
    const plan = planDispatch({ agents: [mira], cards: [supervised], projectSettings: [] });
    expect(plan.start).toEqual([]);
    expect(plan.awaitStart.map((c) => c.id)).toEqual([supervised.id]);

    const approved = { ...supervised, startApproved: true };
    expect(
      planDispatch({ agents: [mira], cards: [approved], projectSettings: [] }).start,
    ).toHaveLength(1);
  });

  it("lets an idle auto-pickup agent take one unassigned card in its project", () => {
    const picker = agent("Picker", { autoPickup: true });
    const mine = card();
    const elsewhere = card({ projectId: otherProject });
    const plan = planDispatch({ agents: [picker], cards: [mine, elsewhere], projectSettings: [] });
    expect(plan.pickups).toEqual([{ cardId: mine.id, agentId: picker.id }]);
    expect(plan.start.map((c) => [c.id, c.agentId])).toEqual([[mine.id, picker.id]]);
  });
});

describe("effectivePermissionMode", () => {
  it("prefers the card, then the project, then the agent", () => {
    const base = card({ agentId: mira.id });
    expect(effectivePermissionMode(base, mira, [])).toBe("auto");
    const projectFull = [{ projectId: project, permissionMode: "full-access" as const }];
    expect(effectivePermissionMode(base, mira, projectFull)).toBe("full-access");
    expect(
      effectivePermissionMode({ ...base, permissionMode: "approval-required" }, mira, projectFull),
    ).toBe("approval-required");
  });

  it("clamps permission modes monotonically via minPermissionMode", () => {
    expect(minPermissionMode("approval-required", "full-access")).toBe("approval-required");
    expect(minPermissionMode("full-access", "approval-required")).toBe("approval-required");
    expect(minPermissionMode("auto", "full-access")).toBe("auto");
    expect(minPermissionMode("full-access", "auto")).toBe("auto");
    expect(minPermissionMode("full-access", "full-access")).toBe("full-access");
  });
});

describe("isPendingChildCard", () => {
  it("treats done, archived, failed, and blocked child cards as terminal", () => {
    expect(isPendingChildCard(card({ status: "today" }))).toBe(true);
    expect(isPendingChildCard(card({ status: "doing" }))).toBe(true);
    expect(
      isPendingChildCard(
        card({ status: "waiting", waitingOn: { type: "you", reason: "review", message: "" } }),
      ),
    ).toBe(true);
    expect(isPendingChildCard(card({ status: "done" }))).toBe(false);
    expect(isPendingChildCard(card({ status: "archived" }))).toBe(false);
    expect(
      isPendingChildCard(
        card({ status: "waiting", waitingOn: { type: "you", reason: "failed", message: "" } }),
      ),
    ).toBe(false);
    expect(
      isPendingChildCard(
        card({ status: "waiting", waitingOn: { type: "you", reason: "blocked", message: "" } }),
      ),
    ).toBe(false);
  });
});

describe("outcomeForRun", () => {
  const now = "2026-12-01T01:00:00.000Z";
  it("closes a Full access card itself and sends others to review", () => {
    const c = card({ agentId: mira.id, status: "doing" });
    expect(outcomeForRun(c, "full-access", "completed", now).status).toBe("done");
    const review = outcomeForRun(c, "auto", "completed", now);
    expect(review.status).toBe("waiting");
    expect(review.waitingOn).toMatchObject({ type: "you", reason: "review" });
  });

  it("marks the second failure as blocked", () => {
    const c = card({ agentId: mira.id, status: "doing" });
    expect(outcomeForRun(c, "auto", "failed", now).waitingOn).toMatchObject({ reason: "failed" });
    expect(outcomeForRun({ ...c, blockedCount: 1 }, "auto", "failed", now).waitingOn).toMatchObject(
      {
        reason: "blocked",
      },
    );
  });
});

describe("validateFileCard", () => {
  const june = agent("June");
  const outsider = agent("Outsider", { projectIds: [otherProject] });
  const state = (cards: BoardCard[]) => ({
    agents: [mira, theo, june, outsider],
    cards,
    projectSettings: [],
  });

  it("files a card for a teammate on the same project", () => {
    const from = card({ agentId: mira.id, status: "doing" });
    expect(
      validateFileCard({ fromCard: from, forAgentName: "theo", state: state([from]) }),
    ).toMatchObject({
      ok: true,
      value: { id: theo.id },
    });
  });

  it("refuses self, chain loops, other projects, depth and idle cards", () => {
    const root = card({ agentId: mira.id, status: "waiting" });
    const child = card({ agentId: theo.id, status: "doing", parentCardId: root.id, chainDepth: 1 });
    const s = state([root, child]);
    expect(validateFileCard({ fromCard: child, forAgentName: "Theo", state: s }).ok).toBe(false);
    expect(validateFileCard({ fromCard: child, forAgentName: "Mira", state: s }).ok).toBe(false);
    expect(validateFileCard({ fromCard: child, forAgentName: "Outsider", state: s }).ok).toBe(
      false,
    );
    expect(
      validateFileCard({ fromCard: { ...child, chainDepth: 3 }, forAgentName: "June", state: s })
        .ok,
    ).toBe(false);
    expect(
      validateFileCard({ fromCard: { ...child, status: "today" }, forAgentName: "June", state: s })
        .ok,
    ).toBe(false);
    expect(validateFileCard({ fromCard: child, forAgentName: "June", state: s }).ok).toBe(true);
  });

  it("allows a parent card already waiting on a first child to fan out a second child card", () => {
    const firstChild = card({ agentId: theo.id, status: "doing" });
    const parent = card({
      agentId: mira.id,
      status: "waiting",
      waitingOn: { type: "card", cardId: firstChild.id },
    });
    const s = state([parent, { ...firstChild, parentCardId: parent.id }]);
    expect(validateFileCard({ fromCard: parent, forAgentName: "June", state: s })).toMatchObject({
      ok: true,
      value: { id: june.id },
    });
  });
});

describe("validateSendBack", () => {
  it("allows two send-backs, then refuses", () => {
    const waiting = card({
      status: "waiting",
      waitingOn: { type: "you", reason: "review", message: "" },
    });
    expect(validateSendBack(waiting)).toEqual({ ok: true, value: 1 });
    expect(validateSendBack({ ...waiting, sentBackCount: 2 }).ok).toBe(false);
    expect(validateSendBack({ ...waiting, status: "today", waitingOn: null }).ok).toBe(false);
  });
});

describe("cardPrompt", () => {
  it("points the agent at the threads of cards it waited on", () => {
    const child = card({
      agentId: theo.id,
      status: "done",
      threadId: ThreadId.make("thread-child"),
    });
    const text = cardPrompt({
      agent: mira,
      card: card({ agentId: mira.id }),
      finishedChildren: [{ card: child, agentName: "Theo" }],
    });
    expect(text).toContain("thread-child");
    expect(text).toContain("Done when: it is done");
  });
});

describe("validateAssignFromChat", () => {
  const chatThreadId = ThreadId.make("thread-chat");
  const pax = agent("Pax", { chats: [{ projectId: project, threadId: chatThreadId }] });
  const bea = agent("Bea");
  const assign = (cards: ReadonlyArray<BoardCard>, forAgentName = "Bea") =>
    validateAssignFromChat({
      chatAgent: pax,
      chatThreadId,
      projectId: project,
      forAgentName,
      state: {
        agents: [pax, bea, agent("Otto", { projectIds: [otherProject] })],
        cards,
        projectSettings: [],
      },
      dayAgo: "2026-12-08T12:00:00.000Z",
    });

  it("stops a chat that has handed out 24 cards in a day, even when all of them are done", () => {
    const today = (count: number) =>
      Array.from({ length: count }, () =>
        card({
          status: "done",
          reportToThreadId: chatThreadId,
          createdAt: "2026-12-09T09:00:00.000Z",
        }),
      );
    expect(assign(today(23))).toMatchObject({ ok: true });
    expect(assign(today(24))).toMatchObject({ ok: false });
    // Cards from before the last 24 hours, and cards other chats filed, don't count.
    const older = today(24).map((c) => ({ ...c, createdAt: "2026-12-07T09:00:00.000Z" }));
    const others = today(24).map((c) => ({ ...c, reportToThreadId: ThreadId.make("thread-x") }));
    expect(assign([...older, ...others])).toMatchObject({ ok: true });
  });

  it("only hands cards to an agent on the chat's project", () => {
    expect(assign([], "Otto")).toMatchObject({ ok: false, message: "Otto isn't on this project." });
  });
});

describe("collectDescendantCardsDepthFirst", () => {
  it("returns descendants in bottom-up depth-first order (grandchildren before children)", () => {
    const root = card({ id: BoardCardId.make("card-root"), createdAt: "2026-12-09T09:00:00.000Z" });
    const childA = card({
      id: BoardCardId.make("card-a"),
      parentCardId: root.id,
      createdAt: "2026-12-09T09:01:00.000Z",
    });
    const childB = card({
      id: BoardCardId.make("card-b"),
      parentCardId: root.id,
      createdAt: "2026-12-09T09:02:00.000Z",
    });
    const grandA1 = card({
      id: BoardCardId.make("card-a1"),
      parentCardId: childA.id,
      createdAt: "2026-12-09T09:03:00.000Z",
    });
    const descendants = collectDescendantCardsDepthFirst(root.id, [root, childB, grandA1, childA]);
    expect(descendants.map((c) => c.id)).toEqual([grandA1.id, childA.id, childB.id]);
  });
});

describe("isWorktreeFallbackError", () => {
  it("matches only genuine non-git / unborn-HEAD errors without masking transient git lock or disk failures", () => {
    expect(isWorktreeFallbackError({ _tag: "ThreadLaunchBaseRefError" })).toBe(true);
    expect(
      isWorktreeFallbackError({
        _tag: "ThreadLaunchError",
        operation: "provision-worktree",
        cause: new Error("fatal: not a git repository"),
      }),
    ).toBe(true);
    expect(isWorktreeFallbackError(new Error("fatal: invalid reference: HEAD"))).toBe(true);
    // Must NOT fall back to root on transient lock, disk-full, or auth errors!
    expect(
      isWorktreeFallbackError({
        _tag: "ThreadLaunchError",
        operation: "provision-worktree",
        cause: new Error("fatal: Unable to create '.git/index.lock': File exists"),
      }),
    ).toBe(false);
    expect(isWorktreeFallbackError(new Error("ENOSPC: no space left on device"))).toBe(false);
    expect(isWorktreeFallbackError(new Error("401 unauthorized API key"))).toBe(false);
  });
});
