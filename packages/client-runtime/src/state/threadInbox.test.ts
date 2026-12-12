import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createInboxReturnTracker,
  sortInboxThreadsNeedsYouFirst,
  sortWorkingThreadsBySend,
  threadNeedsYou,
} from "./threadInbox.ts";

const environmentId = EnvironmentId.make("environment-1");

function thread(id: string, working: boolean) {
  return {
    id: ThreadId.make(id),
    environmentId,
    createdAt: "2026-06-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: working
      ? {
          status: "running" as const,
          activeRunId: null,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: "2026-06-01T00:00:00.000Z",
        }
      : null,
  };
}

describe("createInboxReturnTracker", () => {
  it("stamps a thread when it stops working, but never on the first observation", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", true), thread("b", false)]);
    expect(tracker.returnedAt(thread("a", true))).toBeUndefined();
    expect(tracker.returnedAt(thread("b", false))).toBeUndefined();

    tracker.observe([thread("a", false), thread("b", false)]);
    expect(tracker.returnedAt(thread("a", false))).toBeDefined();
    expect(tracker.returnedAt(thread("b", false))).toBeUndefined();
  });

  it("forgets deleted threads and resets when the beta turns off", () => {
    const tracker = createInboxReturnTracker();
    tracker.observe([thread("a", true), thread("b", true)]);
    tracker.observe([thread("a", false), thread("b", false)]);
    tracker.observe([thread("b", false)]);
    expect(tracker.returnedAt(thread("a", false))).toBeUndefined();
    expect(tracker.returnedAt(thread("b", false))).toBeDefined();

    tracker.observe(null);
    expect(tracker.returnedAt(thread("b", false))).toBeUndefined();
    // After a reset the next call is a fresh baseline again.
    tracker.observe([thread("b", true)]);
    tracker.observe([thread("b", false)]);
    expect(tracker.returnedAt(thread("b", false))).toBeDefined();
  });
});

describe("sortInboxThreadsNeedsYouFirst", () => {
  const idle = (id: string, completedAt: string) => ({
    ...thread(id, false),
    latestRun: {
      runId: RunId.make(`run:${id}`),
      status: "completed" as const,
      requestedAt: completedAt,
      startedAt: completedAt,
      completedAt,
      assistantMessageId: null,
    },
  });

  it("recognises approvals, questions, failures and limits as needing the user", () => {
    expect(threadNeedsYou(thread("a", false))).toBe(false);
    expect(threadNeedsYou(thread("a", true))).toBe(false);
    expect(threadNeedsYou({ ...thread("a", false), hasPendingApprovals: true })).toBe(true);
    expect(threadNeedsYou({ ...thread("a", false), hasPendingUserInput: true })).toBe(true);
    expect(
      threadNeedsYou({
        ...thread("a", false),
        runtime: { ...thread("a", true).runtime!, status: "failed" },
      }),
    ).toBe(true);
  });

  it("lists what is blocked on the user first, then finished work, each newest first", () => {
    const finishedLater = idle("finished-later", "2026-06-01T12:00:00.000Z");
    const finishedEarlier = idle("finished-earlier", "2026-06-01T10:00:00.000Z");
    const asksOld = { ...idle("asks-old", "2026-06-01T09:00:00.000Z"), hasPendingUserInput: true };
    const asksNew = {
      ...idle("asks-new", "2026-06-01T11:00:00.000Z"),
      hasPendingApprovals: true,
    };
    expect(
      sortInboxThreadsNeedsYouFirst([finishedEarlier, asksOld, finishedLater, asksNew]).map(
        (entry) => entry.id,
      ),
    ).toEqual(["asks-new", "asks-old", "finished-later", "finished-earlier"]);
  });
});

describe("sortWorkingThreadsBySend", () => {
  it("orders by the last message the user sent, not by later runs", () => {
    const sentFirst = {
      ...thread("sent-first", true),
      latestUserAuthoredMessageAt: "2026-06-01T01:00:00.000Z",
      // A wake run requested after the other thread's send.
      latestRun: {
        runId: RunId.make("run:wake"),
        status: "running" as const,
        requestedAt: "2026-06-01T04:00:00.000Z",
        startedAt: "2026-06-01T04:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    };
    const sentLast = {
      ...thread("sent-last", true),
      latestUserAuthoredMessageAt: "2026-06-01T02:00:00.000Z",
    };
    // Launched by an agent: no user message, so creation time is the send.
    const launched = { ...thread("launched", true), latestUserAuthoredMessageAt: null };
    expect(
      sortWorkingThreadsBySend([launched, sentFirst, sentLast]).map((thread) => thread.id),
    ).toEqual(["sent-last", "sent-first", "launched"]);
  });
});
