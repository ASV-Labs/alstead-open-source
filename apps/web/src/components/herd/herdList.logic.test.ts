import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  buildHerdList,
  countHerdWaiting,
  resolveHerdSelection,
  stepHerdSelection,
} from "./herdList.logic";

const environmentId = EnvironmentId.make("environment-test");
const options = {
  now: "2026-11-01T12:00:00.000Z",
  supportsSettlement: () => true,
  supportsSnooze: () => true,
};

function runtime(
  status: "running" | "failed" | "idle" | "completed",
  lastErrorClass: string | null = null,
) {
  return {
    status,
    activeRunId: status === "running" ? RunId.make("run-active") : null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    lastErrorClass: lastErrorClass as never,
    updatedAt: "2026-11-01T11:00:00.000Z",
  };
}

function finishedRun(completedAt: string) {
  return {
    runId: RunId.make(`run-${completedAt}`),
    status: "completed" as const,
    requestedAt: completedAt,
    startedAt: completedAt,
    completedAt,
    assistantMessageId: null,
  };
}

// Settled threads read as completed unless a test says otherwise.
function thread(id: string, overrides: Parameters<typeof makeThreadFixture>[0] = {}) {
  return makeThreadFixture({
    id: ThreadId.make(id),
    environmentId,
    runtime: runtime("completed"),
    ...overrides,
  });
}

describe("buildHerdList", () => {
  it("lists needs-you first, then finished newest first, then working", () => {
    const items = buildHerdList(
      [
        thread("old-done", { latestRun: finishedRun("2026-11-01T09:00:00.000Z") }),
        thread("busy", { runtime: runtime("running") }),
        thread("approval", { hasPendingApprovals: true }),
        thread("new-done", { latestRun: finishedRun("2026-11-01T11:00:00.000Z") }),
      ],
      options,
    );
    expect(items.map((item) => [item.thread.id, item.group])).toEqual([
      ["approval", "needs-you"],
      ["new-done", "finished"],
      ["old-done", "finished"],
      ["busy", "working"],
    ]);
  });

  it("leaves out settled, snoozed, archived and subagent threads", () => {
    const items = buildHerdList(
      [
        thread("settled", { settledOverride: "settled" }),
        thread("snoozed", { snoozedUntil: "2026-11-01T13:00:00.000Z" }),
        thread("archived", { archivedAt: "2026-11-01T10:00:00.000Z" }),
        thread("child", {
          lineage: {
            rootThreadId: ThreadId.make("root"),
            parentThreadId: ThreadId.make("root"),
            relationshipToParent: "subagent",
          },
        }),
        thread("kept"),
      ],
      options,
    );
    expect(items.map((item) => item.thread.id)).toEqual(["kept"]);
  });

  it("keeps settled threads on servers without settlement", () => {
    const items = buildHerdList([thread("settled", { settledOverride: "settled" })], {
      ...options,
      supportsSettlement: () => false,
    });
    expect(items).toHaveLength(1);
  });

  it("shows a snooze that has already woken", () => {
    const items = buildHerdList(
      [thread("woke", { snoozedUntil: "2026-11-01T11:00:00.000Z" })],
      options,
    );
    expect(items).toHaveLength(1);
  });

  it("marks approvals and questions as answered in the thread, not by a reply", () => {
    const items = buildHerdList(
      [
        thread("approval", { hasPendingApprovals: true }),
        thread("question", { hasPendingUserInput: true }),
        thread("limited", { runtime: runtime("failed", "usage_limit") }),
      ],
      options,
    );
    const byId = new Map(items.map((item) => [item.thread.id, item]));
    expect(byId.get(ThreadId.make("approval"))).toMatchObject({
      status: "approval",
      canReply: false,
    });
    expect(byId.get(ThreadId.make("question"))).toMatchObject({ status: "input", canReply: false });
    expect(byId.get(ThreadId.make("limited"))).toMatchObject({ status: "limited", canReply: true });
  });

  it("caps finished threads", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      thread(`done-${index}`, {
        latestRun: finishedRun(`2026-11-01T10:${String(index).padStart(2, "0")}:00.000Z`),
      }),
    );
    expect(buildHerdList(many, { ...options, finishedLimit: 5 })).toHaveLength(5);
  });

  it("marks finishes since the last visit as done", () => {
    const items = buildHerdList(
      [
        thread("unseen", {
          latestRun: finishedRun("2026-11-01T11:00:00.000Z"),
          lastVisitedAt: "2026-11-01T10:00:00.000Z",
        }),
        thread("seen", {
          latestRun: finishedRun("2026-11-01T10:00:00.000Z"),
          lastVisitedAt: "2026-11-01T10:30:00.000Z",
        }),
      ],
      options,
    );
    expect(items.map((item) => item.status)).toEqual(["done", "ready"]);
    expect(countHerdWaiting(items)).toBe(1);
  });
});

describe("selection", () => {
  const items = buildHerdList([thread("a", { hasPendingApprovals: true }), thread("b")], options);

  it("keeps a listed selection and falls back to the first row", () => {
    expect(resolveHerdSelection(items, items[1]!.key)?.key).toBe(items[1]!.key);
    expect(resolveHerdSelection(items, "gone")?.key).toBe(items[0]!.key);
    expect(resolveHerdSelection([], null)).toBeNull();
  });

  it("steps within the list", () => {
    expect(stepHerdSelection(items, items[0]!.key, 1)).toBe(items[1]!.key);
    expect(stepHerdSelection(items, items[1]!.key, 1)).toBe(items[1]!.key);
    expect(stepHerdSelection(items, items[0]!.key, -1)).toBe(items[0]!.key);
    expect(stepHerdSelection(items, null, 1)).toBe(items[0]!.key);
    expect(stepHerdSelection([], null, 1)).toBeNull();
  });
});
