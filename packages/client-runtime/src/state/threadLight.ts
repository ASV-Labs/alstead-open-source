import type { EnvironmentThreadShell } from "./models.ts";

/**
 * One status light per thread, the same on every surface: the sidebar, the
 * project picker, the Herd dashboard, Board agent cards, and the phone app.
 *
 * Colors are a system-wide convention (amber approval, indigo input, blue
 * working, red failed, green done, gray idle). Surfaces map `tone` to their
 * own color tokens; nothing here animates.
 */
export type ThreadLightKind =
  | "approval"
  | "input"
  | "failed"
  | "limited"
  | "working"
  | "waiting"
  | "done"
  | "idle";

export type ThreadLightTone = "warning" | "indigo" | "error" | "info" | "success" | "muted";

export interface ThreadLight {
  readonly kind: ThreadLightKind;
  readonly label: string;
  readonly tone: ThreadLightTone;
  /** Blocked on the user: counts toward "Needs you". */
  readonly needsYou: boolean;
}

const LIGHTS: Record<ThreadLightKind, ThreadLight> = {
  approval: { kind: "approval", label: "Approval", tone: "warning", needsYou: true },
  input: { kind: "input", label: "Input", tone: "indigo", needsYou: true },
  failed: { kind: "failed", label: "Failed", tone: "error", needsYou: true },
  limited: { kind: "limited", label: "Limited", tone: "warning", needsYou: true },
  working: { kind: "working", label: "Working", tone: "info", needsYou: false },
  waiting: { kind: "waiting", label: "Waiting", tone: "muted", needsYou: false },
  done: { kind: "done", label: "Done", tone: "success", needsYou: false },
  idle: { kind: "idle", label: "Idle", tone: "muted", needsYou: false },
};

export function threadLightOf(kind: ThreadLightKind): ThreadLight {
  return LIGHTS[kind];
}

export type ThreadLightInput = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "latestRun" | "lastVisitedAt"
>;

/** Finished since the user last opened it. Never-visited counts as read, so a
    fresh install doesn't light every old thread. */
export function threadHasUnseenCompletion(
  thread: Pick<ThreadLightInput, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt
    ? Date.parse(thread.latestRun.completedAt)
    : NaN;
  if (Number.isNaN(completedAt) || !thread.lastVisitedAt) return false;
  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}

const WORKING = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** The light for one thread. Blocked-on-you outranks everything, then
    failures, then work in progress, then an unseen finish. */
export function resolveThreadLight(thread: ThreadLightInput): ThreadLight {
  if (thread.hasPendingApprovals) return LIGHTS.approval;
  if (thread.hasPendingUserInput) return LIGHTS.input;
  const runtime = thread.runtime;
  if (runtime !== null && WORKING.has(runtime.status)) return LIGHTS.working;
  if (runtime?.status === "idle") return LIGHTS.waiting;
  if (runtime?.status === "failed") {
    return runtime.lastErrorClass === "usage_limit" ? LIGHTS.limited : LIGHTS.failed;
  }
  return threadHasUnseenCompletion(thread) ? LIGHTS.done : LIGHTS.idle;
}

const URGENCY: Record<ThreadLightKind, number> = {
  approval: 7,
  input: 6,
  failed: 5,
  limited: 4,
  working: 3,
  done: 2,
  waiting: 1,
  idle: 0,
};

/** The most urgent light among several threads, e.g. for a project. Null
    when there is nothing worth a dot (every thread idle or none at all). */
export function mostUrgentLight(lights: Iterable<ThreadLight>): ThreadLight | null {
  let best: ThreadLight | null = null;
  for (const light of lights) {
    if (best === null || URGENCY[light.kind] > URGENCY[best.kind]) best = light;
  }
  return best === null || best.kind === "idle" || best.kind === "waiting" ? null : best;
}
