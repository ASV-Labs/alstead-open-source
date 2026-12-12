import { describe, expect, it } from "vite-plus/test";
import {
  AgentId,
  BoardCardId,
  ProjectId,
  ProviderInstanceId,
  type Agent,
  type AgentBoardSnapshot,
  type BoardCard,
} from "@t3tools/contracts";

import { agentStatus, boardColumns, cardStatusLine } from "./boardView.logic";

const project = ProjectId.make("p1");
const mira: Agent = {
  id: AgentId.make("a1"),
  name: "Mira",
  job: "Research",
  instructions: "",
  face: { shape: "blob", color: "#3fae96" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "m" },
  defaultPermissionMode: "auto",
  projectIds: [project],
  autoPickup: false,
  paused: false,
  retired: false,
  templateKey: null,
  createdAt: "t",
  updatedAt: "t",
};
const card = (id: string, overrides: Partial<BoardCard>): BoardCard => ({
  id: BoardCardId.make(id),
  projectId: project,
  title: id,
  doneWhen: "done",
  notes: "",
  agentId: mira.id,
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
  createdAt: "t",
  updatedAt: "t",
  startedAt: null,
  completedAt: null,
  ...overrides,
});

describe("board view", () => {
  it("groups cards into the four columns and drops archived ones", () => {
    const snapshot: AgentBoardSnapshot = {
      agents: [mira],
      cards: [card("a", {}), card("b", { status: "doing" }), card("c", { status: "archived" })],
      projectSettings: [],
    };
    const columns = boardColumns(snapshot, null);
    expect(columns.today.map((c) => c.id)).toEqual(["a"]);
    expect(columns.doing.map((c) => c.id)).toEqual(["b"]);
    expect(columns.done).toEqual([]);
  });

  it("says why a Today card is not running", () => {
    const running = card("run", { status: "doing" });
    const queued = card("queued", {});
    const snapshot: AgentBoardSnapshot = {
      agents: [mira],
      cards: [running, queued],
      projectSettings: [],
    };
    expect(cardStatusLine(queued, snapshot)).toBe("Waiting for Mira to finish the current card");
    expect(cardStatusLine(card("x", { agentId: null }), snapshot)).toMatch(/^Unassigned/);
    expect(agentStatus(mira, snapshot)).toMatchObject({
      label: "Working",
      light: { kind: "working" },
    });
  });

  it("puts what needs you ahead of work in progress, and a failed card in red", () => {
    const waiting = (reason: "review" | "failed") =>
      card(`w-${reason}`, { status: "waiting", waitingOn: { type: "you", reason, message: "" } });
    const busy = card("run", { status: "doing" });
    const review: AgentBoardSnapshot = {
      agents: [mira],
      cards: [busy, waiting("review")],
      projectSettings: [],
    };
    expect(agentStatus(mira, review)).toMatchObject({
      label: "Needs you",
      light: { tone: "warning" },
    });
    const failed: AgentBoardSnapshot = {
      agents: [mira],
      cards: [waiting("review"), waiting("failed")],
      projectSettings: [],
    };
    expect(agentStatus(mira, failed)).toMatchObject({ label: "Failed", light: { tone: "error" } });
    const asleep: AgentBoardSnapshot = { agents: [mira], cards: [], projectSettings: [] };
    expect(agentStatus(mira, asleep)).toMatchObject({ label: "Asleep", light: { kind: "idle" } });
    expect(agentStatus({ ...mira, paused: true }, review)).toEqual({
      label: "Paused",
      light: null,
    });
  });
});
