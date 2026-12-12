import {
  latestProviderTurnForAttempt,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Only a failed root turn of the current run owns the thread's failure state. */
export function latestRootProviderFailure(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ProviderFailure | null {
  if (run?.status !== "failed") return null;
  let latest: Extract<OrchestrationV2TurnItem, { type: "error" }> | null = null;
  for (const item of turnItems) {
    if (
      item.type !== "error" ||
      item.status !== "failed" ||
      item.runId !== run.id ||
      item.nodeId !== run.rootNodeId
    )
      continue;
    if (
      latest === null ||
      DateTime.toEpochMillis(item.updatedAt) > DateTime.toEpochMillis(latest.updatedAt) ||
      (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(latest.updatedAt) &&
        (item.ordinal > latest.ordinal || (item.ordinal === latest.ordinal && item.id > latest.id)))
    ) {
      latest = item;
    }
  }
  return latest?.failure ?? null;
}

/** A distinct session failure supersedes the turn's classification. */
export function threadErrorSummary(
  failure: OrchestrationV2ProviderFailure | null,
  sessionError: string | null,
) {
  const currentFailure =
    sessionError !== null && sessionError !== failure?.message ? null : failure;
  return {
    usageLimitResetAt:
      currentFailure?.class === "usage_limit" ? (currentFailure.resetAt ?? null) : null,
    lastError: sessionError ?? failure?.message ?? null,
    lastErrorClass:
      sessionError !== null && sessionError !== failure?.message ? null : (failure?.class ?? null),
  };
}

export function latestExecutedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === null || runRanAfter(run, latest)) latest = run;
  }
  return latest;
}

/**
 * Whether started `run` ran after `other`. Ordinals follow submission, but a
 * run can start ahead of a held queue (a restart continuation, or a message
 * sent while the queue is held), so a queued run resumed later can have a
 * lower ordinal than one that already ended. An unfinished run is the latest.
 */
export function runRanAfter(
  run: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
  other: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
): boolean {
  const end = (candidate: typeof run) =>
    !candidate.completedAt
      ? Number.POSITIVE_INFINITY
      : DateTime.toEpochMillis(candidate.completedAt);
  return end(run) === end(other) ? run.ordinal > other.ordinal : end(run) > end(other);
}

/**
 * The latest run that actually started, when it stopped because the
 * subscription limit was reached. Queued messages after that run must stay
 * queued instead of being sent into the same limit.
 */
export function usageLimitBlockedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const executed = latestExecutedRun(runs);
  if (executed?.status !== "failed") return null;
  const summary = threadErrorSummary(latestRootProviderFailure(executed, turnItems), sessionError);
  return summary.lastErrorClass === "usage_limit" ? executed : null;
}

/**
 * That limited run, when newer runs were queued or cancelled before starting.
 * Callers that treat the highest-ordinal run as the thread outcome would
 * otherwise hide the limit.
 */
export function usageLimitRunPresentedAsLatest(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const blocked = usageLimitBlockedRun(runs, turnItems, sessionError);
  return blocked !== null && runs.some((run) => run.ordinal > blocked.ordinal) ? blocked : null;
}

/**
 * The newest run that is not waiting in a held queue, or null when only held
 * runs exist. A held queue waits for the user, so its runs never stand for the
 * thread's outcome. The SQL thread shell selects the same run.
 */
export function latestUnheldRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

/**
 * How a manual recovery reaches the provider. `continue` asks the agent to pick
 * up where it stopped; `resend` sends the run's original message again because
 * the agent never received it.
 */
export type ManualContinuationKind = "continue" | "resend";

export interface ManualContinuationSource {
  readonly run: OrchestrationV2Run;
  readonly kind: ManualContinuationKind;
  readonly failure: OrchestrationV2ProviderFailure | null;
  /** True when only servers advertising `failedRunContinuation` accept it. */
  readonly requiresFailedRunContinuation: boolean;
}

// Items only the agent produces. Errors, retries, notices and the user's own
// message can all be written for a turn the provider never accepted.
const AGENT_OUTPUT_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "user_input_request",
  "approval_request",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "compaction",
]);

/**
 * The run a user may manually resume, and how. Only the thread's latest
 * executed run qualifies. Interrupted and usage-limited runs are the original
 * policy; other failed runs need `failedRunContinuation`, and never when the
 * provider rejected the request itself (`validation_error`, `retryable: false`)
 * or the workspace could not be prepared (that has its own retry).
 *
 * A failed run resends its original message unless its provider turn produced
 * agent output. A provider turn alone does not prove delivery: Claude records
 * its turn before the CLI reads the prompt, so a turn that failed before any
 * output may never have seen the message.
 *
 * The server guard and every client share this rule, so a client never offers
 * a recovery the server would reject.
 */
export function resolveManualContinuation(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerTurns">,
): ManualContinuationSource | null {
  const run = latestExecutedRun(projection.runs);
  if (run?.status === "interrupted") {
    return { run, kind: "continue", failure: null, requiresFailedRunContinuation: false };
  }
  if (run?.status !== "failed") return null;
  const failure = latestRootProviderFailure(run, projection.turnItems);
  if (failure === null) return null;
  if (failure.class === "usage_limit") {
    return { run, kind: "continue", failure, requiresFailedRunContinuation: false };
  }
  if (
    failure.class === "validation_error" ||
    failure.retryable === false ||
    failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
  ) {
    return null;
  }
  const providerTurn = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  const agentResponded =
    providerTurn !== undefined &&
    projection.turnItems.some(
      (item) => item.providerTurnId === providerTurn.id && AGENT_OUTPUT_ITEM_TYPES.has(item.type),
    );
  return {
    run,
    kind: agentResponded ? "continue" : "resend",
    failure,
    requiresFailedRunContinuation: true,
  };
}
