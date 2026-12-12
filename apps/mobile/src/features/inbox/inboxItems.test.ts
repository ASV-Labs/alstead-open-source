import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListV2Items } from "../threads/threadListV2";
import {
  buildInboxItems,
  inboxItemsAreEqual,
  inboxThreadItems,
  INBOX_REASON_LABEL,
  nextInboxWakeAt,
} from "./inboxItems";

const NOW = "2026-10-13T12:00:00.000Z";
const home = EnvironmentId.make("environment-home");
const vps = EnvironmentId.make("environment-vps");

function runtime(
  status: "running" | "failed" | "completed",
  updatedAt: string,
  lastErrorClass: "usage_limit" | null = null,
): NonNullable<EnvironmentThreadShell["runtime"]> {
  return {
    status,
    activeRunId: status === "running" ? RunId.make("run") : null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: status === "failed" ? "boom" : null,
    lastErrorClass,
    updatedAt,
  };
}

function thread(id: string, patch: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId: home,
    id: ThreadId.make(id),
    title: id,
    updatedAt: "2026-10-13T08:00:00.000Z",
    ...patch,
  });
}

function pullRequest(
  number: number,
  patch: Partial<PullRequestListEntry> = {},
): PullRequestListEntry {
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "owner/haven",
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Haven",
    title: `Change ${number}`,
    url: `https://github.com/owner/haven/pull/${number}`,
    author: { login: "someone", name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00Z`,
    viewerReviewRequested: false,
    labels: [],
    ...patch,
  };
}

function listing(entries: readonly PullRequestListEntry[]): PullRequestListResult {
  return {
    entries,
    nextCursors: {},
    truncated: false,
    viewers: { "github.com": "Owner" },
    providers: [],
    errors: [],
  };
}

const approval = thread("approval", {
  hasPendingApprovals: true,
  runtime: runtime("running", "2026-10-13T09:00:00.000Z"),
});
const question = thread("question", {
  hasPendingUserInput: true,
  runtime: runtime("running", "2026-10-13T11:00:00.000Z"),
});
const failed = thread("failed", { runtime: runtime("failed", "2026-10-13T10:00:00.000Z") });
const limited = thread("limited", {
  runtime: runtime("failed", "2026-10-13T10:30:00.000Z", "usage_limit"),
});
const working = thread("working", { runtime: runtime("running", NOW) });
const done = thread("done", { runtime: runtime("completed", NOW) });

describe("buildInboxItems", () => {
  it("is empty when nothing waits on the owner", () => {
    expect(
      buildInboxItems({
        threads: [working, done],
        pullRequests: [{ environmentId: home, result: listing([pullRequest(1)]) }],
        threadOptions: { now: NOW },
      }),
    ).toEqual([]);
  });

  it("lists blocked threads with the reason each is there", () => {
    const items = buildInboxItems({
      threads: [done, failed, working, approval, limited, question],
      pullRequests: [],
      threadOptions: { now: NOW },
    });
    expect(items.map((item) => [item.key, INBOX_REASON_LABEL[item.reason]])).toEqual([
      [`thread:${home}:question`, "Has a question"],
      [`thread:${home}:approval`, "Needs approval"],
      [`thread:${home}:limited`, "Usage limit reached"],
      [`thread:${home}:failed`, "Run failed"],
    ]);
  });

  it("agrees with the Threads list's Needs attention filter, including what was set aside", () => {
    const threads = [
      approval,
      failed,
      working,
      done,
      { ...failed, id: ThreadId.make("settled"), settledOverride: "settled" as const },
      {
        ...failed,
        id: ThreadId.make("settled-queued"),
        settledOverride: "settled" as const,
      },
      {
        ...failed,
        id: ThreadId.make("snoozed"),
        snoozedAt: "2026-10-13T11:00:00.000Z",
        snoozedUntil: "2026-10-14T09:00:00.000Z",
      },
      { ...failed, id: ThreadId.make("archived"), archivedAt: NOW },
    ];
    const options = { now: NOW, queuedThreadKeys: new Set([`${home}:settled-queued`]) };
    const filtered = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      needsAttentionOnly: true,
      ...options,
    });
    expect(
      inboxThreadItems(threads, options)
        .map((item) => (item.kind === "thread" ? item.thread.id : null))
        .toSorted(),
    ).toEqual(filtered.items.map((item) => item.thread.id).toSorted());
    expect(filtered.items.map((item) => item.thread.id).toSorted()).toEqual([
      "approval",
      "failed",
      "settled-queued",
    ]);
  });

  it("includes review requests, and changes requested or failing checks on the owner's changes", () => {
    const items = buildInboxItems({
      threads: [],
      pullRequests: [
        {
          environmentId: home,
          result: listing([
            pullRequest(1, { viewerReviewRequested: true }),
            pullRequest(2, {
              author: { login: "owner", name: null, avatarUrl: null },
              reviewDecision: "changes-requested",
              checksState: "failing",
            }),
            pullRequest(3, {
              author: { login: "owner", name: null, avatarUrl: null },
              checksState: "failing",
            }),
            // Someone else's change: their checks and reviews are not the owner's move.
            pullRequest(4, { reviewDecision: "changes-requested", checksState: "failing" }),
            pullRequest(5, {
              author: { login: "owner", name: null, avatarUrl: null },
              checksState: "passing",
              reviewDecision: "approved",
            }),
            pullRequest(6, { viewerReviewRequested: true, state: "merged" }),
          ]),
        },
      ],
      threadOptions: { now: NOW },
    });
    expect(items.map((item) => [item.key, INBOX_REASON_LABEL[item.reason]])).toEqual([
      [`pullRequest:${home}:github.com:owner/haven:3`, "Checks failing"],
      [`pullRequest:${home}:github.com:owner/haven:2`, "Changes requested"],
      [`pullRequest:${home}:github.com:owner/haven:1`, "Review requested"],
    ]);
  });

  it("lists a change two environments both see once", () => {
    const shared = pullRequest(7, { viewerReviewRequested: true });
    const items = buildInboxItems({
      threads: [],
      pullRequests: [
        { environmentId: home, result: listing([shared]) },
        { environmentId: vps, result: listing([{ ...shared, repository: "Owner/Haven" }]) },
      ],
      threadOptions: { now: NOW },
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.kind === "pullRequest" && items[0].pullRequest.environmentId).toBe(home);
  });

  it("puts blocked agents first, then stopped runs, then pull requests, newest first in each", () => {
    const items = buildInboxItems({
      threads: [failed, approval, question],
      pullRequests: [
        {
          environmentId: home,
          // Newer than every thread, still after them.
          result: listing([pullRequest(20, { viewerReviewRequested: true })]),
        },
      ],
      threadOptions: { now: NOW },
    });
    expect(items.map((item) => item.reason)).toEqual([
      "question",
      "approval",
      "failed",
      "review-requested",
    ]);
  });
});

describe("nextInboxWakeAt", () => {
  it("is the earliest future wake of a snoozed thread that is blocked on the owner", () => {
    expect(
      nextInboxWakeAt(
        [
          { ...failed, snoozedUntil: "2026-10-14T09:00:00.000Z" },
          { ...approval, snoozedUntil: "2026-10-13T18:00:00.000Z" },
          { ...working, snoozedUntil: "2026-10-13T13:00:00.000Z" },
          { ...question, snoozedUntil: "2026-10-13T11:00:00.000Z" },
        ],
        NOW,
      ),
    ).toBe("2026-10-13T18:00:00.000Z");
    expect(nextInboxWakeAt([working, done], NOW)).toBeNull();
  });
});

describe("inboxItemsAreEqual", () => {
  it("ignores shell churn that the rows do not draw", () => {
    const before = inboxThreadItems([approval], { now: NOW });
    const after = inboxThreadItems([{ ...approval, itemCount: approval.itemCount + 1 }], {
      now: NOW,
    });
    expect(inboxItemsAreEqual(before, after)).toBe(true);
    const renamed = inboxThreadItems([{ ...approval, title: "Renamed" }], { now: NOW });
    expect(inboxItemsAreEqual(before, renamed)).toBe(false);
  });
});
