import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isThreadWorking,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
  threadNeedsYou,
} from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";

import { hasUnseenCompletion, resolveSidebarThreadStatus } from "../Sidebar.logic";

/**
 * The Herd panel's list: every thread you would act on next, across every
 * project and computer. What is blocked on you comes first, then what came
 * back to you, newest first, then what is still working. Settled, snoozed,
 * archived and subagent threads stay out, as in the sidebar.
 */

export type HerdGroup = "needs-you" | "finished" | "working";

export type HerdStatus = "approval" | "input" | "failed" | "limited" | "working" | "done" | "ready";

export interface HerdItem {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly group: HerdGroup;
  readonly status: HerdStatus;
  /** Approvals and questions are answered in the thread, not with a new prompt. */
  readonly canReply: boolean;
}

export interface HerdListOptions {
  /** ISO timestamp used for snooze checks. */
  readonly now: string;
  /** False for servers without settlement: their threads never count as settled. */
  readonly supportsSettlement: (environmentId: string) => boolean;
  readonly supportsSnooze: (environmentId: string) => boolean;
  /** Finished threads shown, newest first. */
  readonly finishedLimit?: number;
}

export const HERD_FINISHED_LIMIT = 25;

export function herdItemKey(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return `${thread.environmentId}:${thread.id}`;
}

function herdStatus(thread: EnvironmentThreadShell): HerdStatus {
  const status = resolveSidebarThreadStatus(thread);
  switch (status) {
    case "approval":
    case "input":
    case "failed":
    case "limited":
    case "working":
      return status;
    case "waiting":
      return "working";
    default:
      return hasUnseenCompletion(thread) ? "done" : "ready";
  }
}

export function buildHerdList(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: HerdListOptions,
): HerdItem[] {
  const needsYou: EnvironmentThreadShell[] = [];
  const finished: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    if (thread.lineage.relationshipToParent === "subagent") continue;
    if (options.supportsSettlement(thread.environmentId) && thread.settledOverride === "settled") {
      continue;
    }
    if (
      options.supportsSnooze(thread.environmentId) &&
      effectiveSnoozed(thread, { now: options.now })
    ) {
      continue;
    }
    if (threadNeedsYou(thread)) needsYou.push(thread);
    else if (isThreadWorking(thread)) working.push(thread);
    else finished.push(thread);
  }
  const item = (thread: EnvironmentThreadShell, group: HerdGroup): HerdItem => {
    const status = herdStatus(thread);
    return {
      key: herdItemKey(thread),
      thread,
      group,
      status,
      canReply: status !== "approval" && status !== "input",
    };
  };
  return [
    ...sortInboxThreadsByReturn(needsYou).map((thread) => item(thread, "needs-you")),
    ...sortInboxThreadsByReturn(finished)
      .slice(0, options.finishedLimit ?? HERD_FINISHED_LIMIT)
      .map((thread) => item(thread, "finished")),
    ...sortWorkingThreadsBySend(working).map((thread) => item(thread, "working")),
  ];
}

/** The count the panel's header shows: what is blocked on you, plus unseen finishes. */
export function countHerdWaiting(items: ReadonlyArray<HerdItem>): number {
  return items.filter((item) => item.group === "needs-you" || item.status === "done").length;
}

/** The item the composer replies to after the list changes: keep the
    selection while it is listed, otherwise the first item. */
export function resolveHerdSelection(
  items: ReadonlyArray<HerdItem>,
  selectedKey: string | null,
): HerdItem | null {
  if (selectedKey !== null) {
    const kept = items.find((item) => item.key === selectedKey);
    if (kept !== undefined) return kept;
  }
  return items[0] ?? null;
}

/** Moves the selection by one row, clamped to the list. */
export function stepHerdSelection(
  items: ReadonlyArray<HerdItem>,
  selectedKey: string | null,
  step: 1 | -1,
): string | null {
  if (items.length === 0) return null;
  const index = items.findIndex((item) => item.key === selectedKey);
  const next = index < 0 ? 0 : Math.min(Math.max(index + step, 0), items.length - 1);
  return items[next]!.key;
}
