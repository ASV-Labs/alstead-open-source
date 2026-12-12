import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { buildAgentsDashboard, dashboardCardMatches } from "./agentsDashboard.ts";

const NOW = "2026-12-09T12:00:00.000Z";

// Only the fields the dashboard reads.
function thread(id: string, over: Record<string, unknown> = {}): EnvironmentThreadShell {
  return {
    environmentId: "env-1",
    id,
    projectId: "p1",
    title: `Thread ${id}`,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
    updatedAt: "2026-12-09T08:00:00.000Z",
    ...over,
  } as unknown as EnvironmentThreadShell;
}

const options = { now: NOW, supportsSettlement: () => true, supportsSnooze: () => true };
const ids = (cards: ReadonlyArray<{ thread: { id: string } }>) => cards.map((c) => c.thread.id);

describe("agents dashboard", () => {
  it("sorts threads into Needs you, Working, Done and Idle", () => {
    const board = buildAgentsDashboard(
      [
        thread("approval", { hasPendingApprovals: true }),
        thread("failed", { runtime: { status: "failed" } }),
        thread("running", { runtime: { status: "running" } }),
        thread("unseen", {
          latestRun: { completedAt: "2026-12-09T09:00:00.000Z" },
          lastVisitedAt: "2026-12-09T08:30:00.000Z",
        }),
        thread("recent", {
          latestRun: { completedAt: "2026-12-09T11:50:00.000Z" },
          lastVisitedAt: "2026-12-09T11:55:00.000Z",
        }),
        thread("old", {
          latestRun: { completedAt: "2026-12-09T09:00:00.000Z" },
          lastVisitedAt: "2026-12-09T10:00:00.000Z",
        }),
      ],
      options,
    );
    expect(ids(board["needs-you"]).sort()).toEqual(["approval", "failed"]);
    expect(ids(board.working)).toEqual(["running"]);
    expect(ids(board.done).sort()).toEqual(["recent", "unseen"]);
    expect(ids(board.idle)).toEqual(["old"]);
  });

  it("nests subagents under their parent instead of giving them cards", () => {
    const board = buildAgentsDashboard(
      [
        thread("parent", { runtime: { status: "running" } }),
        thread("child", {
          runtime: { status: "running" },
          lineage: {
            parentThreadId: "parent",
            relationshipToParent: "subagent",
            rootThreadId: "parent",
          },
        }),
      ],
      options,
    );
    expect(ids(board.working)).toEqual(["parent"]);
    expect(ids(board.working[0]!.subagents)).toEqual(["child"]);
  });

  it("leaves out settled, snoozed and archived threads", () => {
    const board = buildAgentsDashboard(
      [
        thread("settled", { hasPendingApprovals: true, settledOverride: "settled" }),
        // A quiet snoozed thread stays hidden; one that asks for something wakes on its own.
        thread("snoozed", { snoozedUntil: "2026-12-09T13:00:00.000Z" }),
        thread("archived", { hasPendingApprovals: true, archivedAt: "2026-12-01T00:00:00.000Z" }),
      ],
      options,
    );
    expect(Object.values(board).flat()).toEqual([]);
  });

  it("searches by title, project or agent", () => {
    const [card] = buildAgentsDashboard([thread("a", { hasPendingApprovals: true })], options)[
      "needs-you"
    ];
    expect(dashboardCardMatches(card!, "thread a", { project: null, agent: null })).toBe(true);
    expect(dashboardCardMatches(card!, "notes", { project: "offline-notes", agent: null })).toBe(
      true,
    );
    expect(dashboardCardMatches(card!, "codex", { project: null, agent: "Codex" })).toBe(true);
    expect(dashboardCardMatches(card!, "zzz", { project: "x", agent: "y" })).toBe(false);
  });
});
