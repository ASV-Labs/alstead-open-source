import { describe, expect, it } from "vite-plus/test";
import type {
  Agent,
  AgentBoardSnapshot,
  AgentId,
  BoardCard,
  BoardCardId,
  EnvironmentId,
  ProjectId,
} from "@alstead/contracts";

import {
  STATUS_LIGHT_COLORS,
  agentStatusLight,
  boardCardReasonLine,
  boardCardStatusLight,
  countAgentCards,
  groupBoardCards,
  groupCardsByBot,
  pickDefaultBoardEnvironmentId,
  summarizeBoardBots,
  waitingOnYouCardCount,
} from "./boardLogic";

const PROJECT_A = "proj_a" as ProjectId;
const AGENT_1 = "agent_1" as AgentId;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_1,
    name: "Finn",
    job: "Mobile engineer",
    instructions: "",
    face: { shape: "blob", color: "#3B82F6" },
    modelSelection: {
      model: "claude-sonnet-4-5",
      instanceId: "default",
    } as unknown as Agent["modelSelection"],
    defaultPermissionMode: "approval-required",
    projectIds: [PROJECT_A],
    autoPickup: true,
    paused: false,
    retired: false,
    templateKey: null,
    createdAt: "2026-12-09T10:00:00.000Z" as Agent["createdAt"],
    updatedAt: "2026-12-09T10:00:00.000Z" as Agent["updatedAt"],
    ...overrides,
  };
}

function makeCard(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    id: "card_1" as BoardCardId,
    projectId: PROJECT_A,
    title: "Add foldable layout",
    doneWhen: "Split view works on Fold 8 and iPhone Duo",
    notes: "",
    agentId: AGENT_1,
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
    createdAt: "2026-12-09T10:00:00.000Z" as BoardCard["createdAt"],
    updatedAt: "2026-12-09T10:00:00.000Z" as BoardCard["updatedAt"],
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

describe("boardLogic status lights and grouping", () => {
  it("reports every card status in words and uses true neutral gray for idle", () => {
    expect(boardCardStatusLight(makeCard({ status: "today" }))).toEqual({
      tone: "idle",
      word: "Today",
      dotColor: STATUS_LIGHT_COLORS.idle,
    });
    expect(boardCardStatusLight(makeCard({ status: "doing" }))).toEqual({
      tone: "working",
      word: "Working",
      dotColor: "#3B82F6",
    });
    expect(boardCardStatusLight(makeCard({ status: "done" }))).toEqual({
      tone: "done",
      word: "Done",
      dotColor: "#10B981",
    });
    expect(
      boardCardStatusLight(
        makeCard({
          status: "waiting",
          waitingOn: { type: "you", reason: "review", message: "Check the diff" },
        }),
      ),
    ).toEqual({
      tone: "waiting",
      word: "Needs review",
      dotColor: STATUS_LIGHT_COLORS.waiting,
    });
    expect(
      boardCardStatusLight(
        makeCard({
          status: "waiting",
          waitingOn: { type: "you", reason: "failed", message: "Tests failed" },
        }),
      ),
    ).toEqual({
      tone: "failed",
      word: "Failed",
      dotColor: STATUS_LIGHT_COLORS.failed,
    });
  });

  it("prioritizes failed > needs you > working > true gray idle for agent lights", () => {
    const agent = makeAgent();
    const idleSnapshot: AgentBoardSnapshot = {
      agents: [agent],
      cards: [],
      projectSettings: [],
    };
    expect(agentStatusLight(agent, idleSnapshot)).toEqual({
      tone: "idle",
      word: "Idle",
      dotColor: STATUS_LIGHT_COLORS.idle,
    });

    const workingSnapshot: AgentBoardSnapshot = {
      agents: [agent],
      cards: [makeCard({ status: "doing" })],
      projectSettings: [],
    };
    expect(agentStatusLight(agent, workingSnapshot)?.word).toBe("Working");

    const needsYouSnapshot: AgentBoardSnapshot = {
      agents: [agent],
      cards: [
        makeCard({ status: "doing" }),
        makeCard({
          id: "card_2" as BoardCardId,
          status: "waiting",
          waitingOn: { type: "you", reason: "start", message: "Approve start" },
        }),
      ],
      projectSettings: [],
    };
    expect(agentStatusLight(agent, needsYouSnapshot)?.word).toBe("Needs you");
    expect(waitingOnYouCardCount(needsYouSnapshot)).toBe(1);
    expect(agentStatusLight(makeAgent({ paused: true }), workingSnapshot)).toBeNull();
  });

  it("groups cards, excludes archived, filters by search, and sorts waiting-on-you first", () => {
    const waitingOnCard = makeCard({
      id: "card_wait_agent" as BoardCardId,
      title: "Waiting on teammate",
      status: "waiting",
      waitingOn: { type: "card", cardId: "card_1" as BoardCardId },
    });
    const waitingOnYou = makeCard({
      id: "card_wait_you" as BoardCardId,
      title: "Waiting on review",
      status: "waiting",
      waitingOn: { type: "you", reason: "review", message: "Ready to accept" },
    });
    const archived = makeCard({
      id: "card_archived" as BoardCardId,
      title: "Old card",
      status: "archived",
    });
    const snapshot: AgentBoardSnapshot = {
      agents: [makeAgent()],
      cards: [waitingOnCard, waitingOnYou, archived],
      projectSettings: [],
    };

    const grouped = groupBoardCards(snapshot);
    expect(grouped.waiting.map((card) => card.id)).toEqual(["card_wait_you", "card_wait_agent"]);
    expect(boardCardReasonLine(waitingOnYou, snapshot)).toBe("On you · Ready to accept");

    const searched = groupBoardCards(snapshot, { query: "review" });
    expect(searched.waiting.map((card) => card.id)).toEqual(["card_wait_you"]);
  });

  it("counts per-bot cards, groups cards beneath each bot by attention priority, and picks active board environments", () => {
    const mira = makeAgent({ id: "agent_mira" as AgentId, name: "Mira" });
    const quinn = makeAgent({ id: "agent_quinn" as AgentId, name: "Quinn" });
    const snapshot: AgentBoardSnapshot = {
      agents: [mira, quinn],
      cards: [
        makeCard({ id: "c_done" as BoardCardId, agentId: quinn.id, status: "done" }),
        makeCard({
          id: "c_review" as BoardCardId,
          agentId: quinn.id,
          status: "waiting",
          waitingOn: { type: "you", reason: "review", message: "Inspect patch" },
        }),
        makeCard({ id: "c_doing" as BoardCardId, agentId: mira.id, status: "doing" }),
        makeCard({ id: "c_unassigned" as BoardCardId, agentId: null, status: "today" }),
      ],
      projectSettings: [],
    };

    expect(countAgentCards(quinn.id, snapshot)).toEqual({
      total: 2,
      waitingOnYou: 1,
      waiting: 1,
      doing: 0,
      today: 0,
      done: 1,
    });

    const groupedByBot = groupCardsByBot(snapshot);
    expect(groupedByBot.map((g) => g.agent?.name ?? "Unassigned")).toEqual([
      "Quinn",
      "Mira",
      "Unassigned",
    ]);
    expect(groupedByBot[0]?.cards.map((c) => c.id)).toEqual(["c_review", "c_done"]);

    const envA = "env_a" as EnvironmentId;
    const envB = "env_b" as EnvironmentId;
    const snapshots = new Map([
      [envA, { snapshot: { agents: [], cards: [], projectSettings: [] }, syncStatus: null }],
      [envB, { snapshot, syncStatus: null }],
    ]);
    expect(
      pickDefaultBoardEnvironmentId(
        [
          { environmentId: envA, isEnabled: true, connectionState: "connected" },
          { environmentId: envB, isEnabled: true, connectionState: "connected" },
        ],
        snapshots,
      ),
    ).toBe(envB);
  });

  it("summarizes multi-computer bots by attention priority and includes synced Alstead cards", () => {
    const envStudio = "env_studio" as EnvironmentId;
    const envCloud = "env_cloud" as EnvironmentId;
    const envOffline = "env_offline" as EnvironmentId;

    const failedBot = makeAgent({ id: "a_fail" as AgentId, name: "Sentinel" });
    const pausedBot = makeAgent({ id: "a_paused" as AgentId, name: "ArchiveBot", paused: true });
    const retiredBot = makeAgent({ id: "a_retired" as AgentId, name: "OldBot", retired: true });
    const waitingBot = makeAgent({ id: "a_wait" as AgentId, name: "Quinn" });

    const summary = summarizeBoardBots([
      {
        environmentId: envStudio,
        environmentLabel: "Studio M4 Max",
        connectionState: "connected",
        snapshot: {
          agents: [pausedBot, retiredBot, waitingBot],
          cards: [
            makeCard({
              id: "c_wait" as BoardCardId,
              agentId: waitingBot.id,
              status: "waiting",
              waitingOn: { type: "you", reason: "review", message: "Review diff" },
            }),
            makeCard({
              id: "c_arch" as BoardCardId,
              agentId: pausedBot.id,
              status: "archived",
            }),
          ],
          projectSettings: [],
        },
        syncStatus: null,
      },
      {
        environmentId: envCloud,
        environmentLabel: "Cloud Box",
        connectionState: "connected",
        snapshot: {
          agents: [failedBot],
          cards: [
            makeCard({
              id: "c_fail" as BoardCardId,
              agentId: failedBot.id,
              status: "waiting",
              waitingOn: { type: "you", reason: "failed", message: "Exit 1" },
            }),
          ],
          projectSettings: [],
        },
        syncStatus: {
          configured: true,
          alsteadUrl: "https://alstead.online",
          computer: "cloud-box",
          lastSyncAt: null,
          lastError: null,
          alsteadCards: [
            {
              id: "oc_1",
              title: "Online waiting card",
              doneWhen: "Verify sync",
              status: "waiting_you",
              waitReason: "Ready to review",
              agentName: "Sentinel",
              updatedAt: "2026-12-12T10:00:00.000Z" as Agent["updatedAt"],
            },
          ],
        },
      },
      {
        environmentId: envOffline,
        environmentLabel: "Offline",
        connectionState: "disconnected",
        snapshot: {
          agents: [makeAgent({ id: "a_off" as AgentId, name: "Ghost" })],
          cards: [makeCard({ id: "c_off" as BoardCardId, status: "waiting" })],
          projectSettings: [],
        },
        syncStatus: null,
      },
    ]);

    expect(summary.bots.map((item) => item.agent.name)).toEqual([
      "Sentinel",
      "Quinn",
      "ArchiveBot",
    ]);
    expect(summary.totalOpenCards).toBe(3);
    expect(summary.totalWaitingCount).toBe(3);
  });
});
