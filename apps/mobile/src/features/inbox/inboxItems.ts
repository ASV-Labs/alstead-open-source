import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, PullRequestListResult } from "@t3tools/contracts";

import {
  resolveThreadListV2Status,
  threadListedAsNeedingAttention,
  threadNeedsAttention,
} from "../threads/threadListV2";
import {
  pullRequestListKey,
  scopedPullRequestListKey,
  type EnvironmentPullRequestListEntry,
} from "../pull-requests/pullRequestList";

/**
 * The Inbox is everything waiting on the owner across paired environments:
 * threads the Needs attention filter lists, and open pull requests that are
 * the owner's move. Pull request reasons only use what a listing row carries.
 */
export type InboxThreadReason = "approval" | "question" | "failed" | "limited";
export type InboxPullRequestReason = "review-requested" | "changes-requested" | "checks-failing";
export type InboxReason = InboxThreadReason | InboxPullRequestReason;

export type InboxItem =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly reason: InboxThreadReason;
      /** When the thread's run last changed: roughly when it started waiting. */
      readonly at: string;
      readonly thread: EnvironmentThreadShell;
    }
  | {
      readonly kind: "pullRequest";
      readonly key: string;
      readonly reason: InboxPullRequestReason;
      readonly at: string;
      readonly pullRequest: EnvironmentPullRequestListEntry;
    };

export const INBOX_REASON_LABEL: Readonly<Record<InboxReason, string>> = {
  approval: "Needs approval",
  question: "Has a question",
  failed: "Run failed",
  limited: "Usage limit reached",
  "review-requested": "Review requested",
  "changes-requested": "Changes requested",
  "checks-failing": "Checks failing",
};

/** Agents blocked mid-run come first, then stopped runs, then pull requests. */
const REASON_RANK: Readonly<Record<InboxReason, number>> = {
  approval: 0,
  question: 0,
  failed: 1,
  limited: 1,
  "review-requested": 2,
  "changes-requested": 2,
  "checks-failing": 2,
};

export interface InboxThreadOptions {
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
  readonly queuedThreadKeys?: ReadonlySet<string> | undefined;
}

function threadReason(thread: EnvironmentThreadShell): InboxThreadReason | null {
  switch (resolveThreadListV2Status(thread)) {
    case "approval":
      return "approval";
    case "input":
      return "question";
    case "failed":
      return "failed";
    case "limited":
      return "limited";
    default:
      return null;
  }
}

export function inboxThreadItems(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: InboxThreadOptions,
): InboxItem[] {
  const items: InboxItem[] = [];
  for (const thread of threads) {
    if (!threadListedAsNeedingAttention(thread, options)) continue;
    const reason = threadReason(thread);
    if (reason === null) continue;
    items.push({
      kind: "thread",
      key: `thread:${thread.environmentId}:${thread.id}`,
      reason,
      at: thread.runtime?.updatedAt ?? thread.updatedAt,
      thread,
    });
  }
  return items;
}

/**
 * The next time a snoozed thread that is blocked on the owner wakes, which is
 * when the Inbox has to look again without any shell having changed.
 */
export function nextInboxWakeAt(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
): string | null {
  const nowMs = Date.parse(now);
  let next: string | null = null;
  let nextMs = Number.POSITIVE_INFINITY;
  for (const thread of threads) {
    if (thread.snoozedUntil == null || !threadNeedsAttention(thread)) continue;
    const wakeMs = Date.parse(thread.snoozedUntil);
    if (Number.isNaN(wakeMs) || wakeMs <= nowMs || wakeMs >= nextMs) continue;
    next = thread.snoozedUntil;
    nextMs = wakeMs;
  }
  return next;
}

/**
 * Review requests are the owner's whoever wrote the change; changes requested
 * and failing checks only on changes the signed-in account authored.
 */
export function inboxPullRequestReason(
  entry: EnvironmentPullRequestListEntry,
  viewer: string | undefined,
): InboxPullRequestReason | null {
  if (entry.state !== "open") return null;
  if (entry.viewerReviewRequested) return "review-requested";
  const authored =
    viewer !== undefined &&
    entry.author !== null &&
    entry.author.login.toLowerCase() === viewer.toLowerCase();
  if (!authored) return null;
  if (entry.reviewDecision === "changes-requested") return "changes-requested";
  if (entry.checksState === "failing") return "checks-failing";
  return null;
}

/** The same change listed by two environments appears once, from the first. */
export function inboxPullRequestItems(
  sources: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: PullRequestListResult;
  }>,
): InboxItem[] {
  const seen = new Set<string>();
  const items: InboxItem[] = [];
  for (const { environmentId, result } of sources) {
    for (const row of result.entries) {
      const entry: EnvironmentPullRequestListEntry = { ...row, environmentId };
      const reason = inboxPullRequestReason(entry, result.viewers[entry.host]);
      if (reason === null) continue;
      const identity = pullRequestListKey(entry);
      if (seen.has(identity)) continue;
      seen.add(identity);
      items.push({
        kind: "pullRequest",
        key: `pullRequest:${scopedPullRequestListKey(entry)}`,
        reason,
        at: entry.updatedAt,
        pullRequest: entry,
      });
    }
  }
  return items;
}

function timestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Groups by urgency, newest first within a group, key as the stable tiebreak. */
export function sortInboxItems(items: ReadonlyArray<InboxItem>): InboxItem[] {
  return [...items].sort(
    (left, right) =>
      REASON_RANK[left.reason] - REASON_RANK[right.reason] ||
      timestampMs(right.at) - timestampMs(left.at) ||
      left.key.localeCompare(right.key),
  );
}

export function buildInboxItems(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pullRequests: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: PullRequestListResult;
  }>;
  readonly threadOptions: InboxThreadOptions;
}): InboxItem[] {
  return sortInboxItems([
    ...inboxThreadItems(input.threads, input.threadOptions),
    ...inboxPullRequestItems(input.pullRequests),
  ]);
}

/** What a row draws; equal lists let subscribers skip a render. */
export function inboxItemsAreEqual(
  previous: ReadonlyArray<InboxItem>,
  next: ReadonlyArray<InboxItem>,
): boolean {
  return (
    previous === next ||
    (previous.length === next.length &&
      previous.every((item, index) => {
        const other = next[index]!;
        if (item.key !== other.key || item.reason !== other.reason || item.at !== other.at)
          return false;
        return item.kind === "thread" && other.kind === "thread"
          ? item.thread.title === other.thread.title &&
              item.thread.runtime?.lastError === other.thread.runtime?.lastError
          : item.kind === "pullRequest" && other.kind === "pullRequest"
            ? item.pullRequest.title === other.pullRequest.title
            : false;
      }))
  );
}
