import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { resolveThreadLight, type ThreadLight } from "./threadLight.ts";

/**
 * Live agents: every thread across every project and computer in four
 * columns, the way Orca's Agent Dashboard lays them out. Shared so web and
 * mobile sort and group them the same way.
 *
 * - Needs you: approval, input, failed or limited.
 * - Working: running, starting, queued or waiting on background work.
 * - Done: finished since you last looked, or within the last 30 minutes.
 * - Idle: everything else. Surfaces hide it by default.
 *
 * Settled, snoozed and archived threads stay out, as in the sidebar.
 * Subagents sit under their parent rather than as cards of their own.
 */
export type DashboardColumn = "needs-you" | "working" | "done" | "idle";

export interface DashboardSubagent {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly light: ThreadLight;
}

export interface DashboardCard extends DashboardSubagent {
  readonly column: DashboardColumn;
  /** When the thread last did something, for the card's age and the sort. */
  readonly activeAt: string;
  readonly subagents: ReadonlyArray<DashboardSubagent>;
}

export type AgentsDashboard = Readonly<Record<DashboardColumn, ReadonlyArray<DashboardCard>>>;

export const DASHBOARD_IDLE_AFTER_MS = 30 * 60 * 1000;

export interface AgentsDashboardOptions {
  /** ISO timestamp: snooze checks and the idle cutoff use it. */
  readonly now: string;
  readonly supportsSettlement: (environmentId: string) => boolean;
  readonly supportsSnooze: (environmentId: string) => boolean;
  readonly idleAfterMs?: number;
}

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  `${thread.environmentId}:${thread.id}`;

function activeAtOf(thread: EnvironmentThreadShell): string {
  return thread.latestRun?.completedAt ?? thread.latestRun?.startedAt ?? thread.updatedAt;
}

function columnOf(
  light: ThreadLight,
  activeAt: string,
  nowMs: number,
  idleAfterMs: number,
): DashboardColumn {
  if (light.needsYou) return "needs-you";
  if (light.kind === "working" || light.kind === "waiting") return "working";
  if (light.kind === "done") return "done";
  const at = Date.parse(activeAt);
  return !Number.isNaN(at) && nowMs - at < idleAfterMs ? "done" : "idle";
}

function newestFirst(a: DashboardCard, b: DashboardCard): number {
  return Date.parse(b.activeAt) - Date.parse(a.activeAt) || a.key.localeCompare(b.key);
}

export function buildAgentsDashboard(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  options: AgentsDashboardOptions,
): AgentsDashboard {
  const nowMs = Date.parse(options.now);
  const idleAfterMs = options.idleAfterMs ?? DASHBOARD_IDLE_AFTER_MS;
  const shown = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      !(options.supportsSettlement(thread.environmentId) && thread.settledOverride === "settled") &&
      !(
        options.supportsSnooze(thread.environmentId) &&
        effectiveSnoozed(thread, { now: options.now })
      ),
  );

  const subagentsByParent = new Map<string, DashboardSubagent[]>();
  for (const thread of shown) {
    if (
      thread.lineage.relationshipToParent !== "subagent" ||
      thread.lineage.parentThreadId === null
    ) {
      continue;
    }
    const parentKey = `${thread.environmentId}:${thread.lineage.parentThreadId}`;
    const list = subagentsByParent.get(parentKey) ?? [];
    list.push({ key: keyOf(thread), thread, light: resolveThreadLight(thread) });
    subagentsByParent.set(parentKey, list);
  }

  const columns: Record<DashboardColumn, DashboardCard[]> = {
    "needs-you": [],
    working: [],
    done: [],
    idle: [],
  };
  for (const thread of shown) {
    if (thread.lineage.relationshipToParent === "subagent") continue;
    const key = keyOf(thread);
    const light = resolveThreadLight(thread);
    const activeAt = activeAtOf(thread);
    const column = columnOf(light, activeAt, nowMs, idleAfterMs);
    columns[column].push({
      key,
      thread,
      light,
      column,
      activeAt,
      subagents: subagentsByParent.get(key) ?? [],
    });
  }
  for (const column of Object.values(columns)) column.sort(newestFirst);
  return columns;
}

/** Matches a card against the dashboard's search box: title, project or agent. */
export function dashboardCardMatches(
  card: DashboardCard,
  query: string,
  labels: { readonly project: string | null; readonly agent: string | null },
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [card.thread.title, labels.project, labels.agent].some(
    (text) => text !== null && text.toLowerCase().includes(needle),
  );
}
