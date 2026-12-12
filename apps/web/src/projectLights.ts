import type { ScopedProjectRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  mostUrgentLight,
  resolveThreadLight,
  type ThreadLight,
} from "@t3tools/client-runtime/state/thread-light";

type LightThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "settledOverride"
  | "snoozedUntil"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "runtime"
  | "latestRun"
  | "lastVisitedAt"
>;

/**
 * Each project's light is its most urgent thread's light, so a project that
 * needs you reads amber in the project picker without opening it. The same
 * threads count as in the Dock badge: subagents, settled, snoozed and archived
 * threads stay out.
 */
function counts(thread: LightThread, now: number): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (thread.lineage.relationshipToParent === "subagent") return false;
  if (thread.settledOverride === "settled") return false;
  const snoozedUntil = thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : Number.NaN;
  return Number.isNaN(snoozedUntil) || snoozedUntil <= now;
}

/** Threads blocked on you (approval, input, failed or limited) across every
    project and computer: the sidebar's "Needs you" count. Unlike the Dock
    badge it leaves out unseen finishes, which aren't waiting on anything. */
export function countNeedsYou(
  threads: ReadonlyArray<LightThread>,
  now: number = Date.now(),
): number {
  return threads.filter((thread) => counts(thread, now) && resolveThreadLight(thread).needsYou)
    .length;
}

export function projectLightsByKey(
  groups: ReadonlyArray<{
    readonly projectKey: string;
    readonly memberProjectRefs: readonly ScopedProjectRef[];
  }>,
  threads: ReadonlyArray<LightThread>,
  now: number = Date.now(),
): Map<string, ThreadLight> {
  const byProject = new Map<string, ThreadLight[]>();
  for (const thread of threads) {
    if (!counts(thread, now)) continue;
    const key = `${thread.environmentId}:${thread.projectId}`;
    const lights = byProject.get(key) ?? [];
    lights.push(resolveThreadLight(thread));
    byProject.set(key, lights);
  }
  const result = new Map<string, ThreadLight>();
  for (const group of groups) {
    const light = mostUrgentLight(
      group.memberProjectRefs.flatMap(
        (ref) => byProject.get(`${ref.environmentId}:${ref.projectId}`) ?? [],
      ),
    );
    if (light !== null) result.set(group.projectKey, light);
  }
  return result;
}

/** While the sidebar shows one project, the light of the others, but only when
    one of them needs you: work in progress elsewhere isn't worth a signal. */
export function otherProjectsNeedYou(
  lights: ReadonlyMap<string, ThreadLight>,
  scopedProjectKey: string | null,
): ThreadLight | null {
  if (scopedProjectKey === null) return null;
  return mostUrgentLight(
    [...lights]
      .filter(([key, light]) => key !== scopedProjectKey && light.needsYou)
      .map(([, light]) => light),
  );
}
