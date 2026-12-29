/**
 * Pure, strongly-typed sequential batch step executor for HALO's `halo_run_steps`
 * capability.
 *
 * Cuts local LLM round-trips 3x–4x by allowing planners to submit bounded micro-batches
 * (1–10 steps) and running a single optional `observeNow()` snapshot at the end rather
 * than after every individual action.
 *
 * Safety invariants:
 * - Validates batch size (1..10) and step bounds (including `wait` in 50..2000 ms) BEFORE
 *   executing step 0.
 * - Executes strictly sequentially; stops immediately on the first error, guard refusal,
 *   approval denial, confirmation hold, or external cancellation.
 * - Never replays completed steps and explicitly reports completed vs. skipped steps so
 *   planners never double-fire side effects.
 * - Uses Effect `Clock` / `Effect.sleep` (zero raw `Date.now()` or `setTimeout`).
 *
 * @module halo/HaloStepRunner
 */
import {
  HaloAppInput,
  HaloClickElementInput,
  HaloClickInput,
  HaloClickTargetInput,
  HaloError,
  HaloKeyInput,
  HaloScrollInput,
  type HaloTextOutput,
  HaloTypeInput,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export const HALO_BATCH_MAX_STEPS = 10;
export const HALO_BATCH_MIN_WAIT_MS = 50;
export const HALO_BATCH_MAX_WAIT_MS = 2_000;

export const HaloBatchClickStep = Schema.Struct({
  kind: Schema.Literal("click"),
  ...HaloClickInput.fields,
});
export type HaloBatchClickStep = typeof HaloBatchClickStep.Type;

export const HaloBatchClickElementStep = Schema.Struct({
  kind: Schema.Literal("click_element"),
  ...HaloClickElementInput.fields,
});
export type HaloBatchClickElementStep = typeof HaloBatchClickElementStep.Type;

export const HaloBatchClickTargetStep = Schema.Struct({
  kind: Schema.Literal("click_target"),
  ...HaloClickTargetInput.fields,
});
export type HaloBatchClickTargetStep = typeof HaloBatchClickTargetStep.Type;

export const HaloBatchTypeStep = Schema.Struct({
  kind: Schema.Literal("type"),
  ...HaloTypeInput.fields,
});
export type HaloBatchTypeStep = typeof HaloBatchTypeStep.Type;

export const HaloBatchKeyStep = Schema.Struct({
  kind: Schema.Literal("key"),
  ...HaloKeyInput.fields,
});
export type HaloBatchKeyStep = typeof HaloBatchKeyStep.Type;

export const HaloBatchScrollStep = Schema.Struct({
  kind: Schema.Literal("scroll"),
  ...HaloScrollInput.fields,
});
export type HaloBatchScrollStep = typeof HaloBatchScrollStep.Type;

export const HaloBatchAppStep = Schema.Struct({
  kind: Schema.Literal("app"),
  ...HaloAppInput.fields,
});
export type HaloBatchAppStep = typeof HaloBatchAppStep.Type;

export const HaloBatchWaitStep = Schema.Struct({
  kind: Schema.Literal("wait"),
  ms: Schema.Int.check(
    Schema.isBetween({
      minimum: HALO_BATCH_MIN_WAIT_MS,
      maximum: HALO_BATCH_MAX_WAIT_MS,
    }),
  ),
});
export type HaloBatchWaitStep = typeof HaloBatchWaitStep.Type;

export const HaloBatchStep = Schema.Union([
  HaloBatchClickStep,
  HaloBatchClickElementStep,
  HaloBatchClickTargetStep,
  HaloBatchTypeStep,
  HaloBatchKeyStep,
  HaloBatchScrollStep,
  HaloBatchAppStep,
  HaloBatchWaitStep,
]);
export type HaloBatchStep = typeof HaloBatchStep.Type;

export const HaloBatchStepsInput = Schema.Struct({
  steps: Schema.Array(HaloBatchStep).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(HALO_BATCH_MAX_STEPS),
  ),
});
export type HaloBatchStepsInput = typeof HaloBatchStepsInput.Type;

export interface HaloBatchStepExecutors {
  readonly click: (input: HaloClickInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly clickElement: (input: HaloClickElementInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly clickTarget: (input: HaloClickTargetInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly type: (input: HaloTypeInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly key: (input: HaloKeyInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly scroll: (input: HaloScrollInput) => Effect.Effect<HaloTextOutput, HaloError>;
  readonly app: (input: HaloAppInput) => Effect.Effect<HaloTextOutput, HaloError>;
  /** Optional custom wait implementation; defaults to Effect.sleep(Duration.millis(ms)). */
  readonly wait?: ((ms: number) => Effect.Effect<void, HaloError>) | undefined;
}

export type HaloBatchStepStatus = "ok" | "error" | "denied" | "cancelled" | "needs_confirmation";

export type HaloBatchStopReason =
  | "completed"
  | "error"
  | "denied"
  | "cancelled"
  | "needs_confirmation";

export interface HaloBatchStepResult {
  readonly index: number;
  readonly kind: HaloBatchStep["kind"];
  readonly status: HaloBatchStepStatus;
  readonly summary: string;
  readonly ms: number;
  readonly errorCode?: HaloError["code"] | undefined;
  readonly errorMessage?: string | undefined;
  readonly observationId?: string | undefined;
  readonly pendingApprovalId?: string | undefined;
}

export interface HaloBatchRunOptions {
  /** External cancellation signal (kill switch, barge-in, client disconnect). */
  readonly signal?: AbortSignal | undefined;
  /** Optional cooperative cancellation predicate checked before every step. */
  readonly isCancelled?: (() => boolean) | undefined;
  /**
   * Optional single post-batch screen observation invoked ONCE after the batch finishes
   * (never between intermediate steps) to cut local LLM round-trips.
   */
  readonly observeNow?: (() => Effect.Effect<string | undefined, HaloError>) | undefined;
  /**
   * When true, still runs a single final `observeNow()` if at least one step completed
   * before a non-cancelled failure so the planner sees updated screen state.
   * Defaults to false; never called when cancelled or when 0 steps completed.
   */
  readonly observeOnFailure?: boolean | undefined;
  /** Optional callback invoked immediately after each step settles. */
  readonly onStepComplete?: ((result: HaloBatchStepResult) => void) | undefined;
}

export interface HaloBatchRunResult {
  readonly ok: boolean;
  readonly totalSteps: number;
  readonly completedSteps: number;
  readonly stoppedAtIndex: number | null;
  readonly stopReason: HaloBatchStopReason;
  readonly errorCode?: HaloError["code"] | undefined;
  readonly errorMessage?: string | undefined;
  readonly pendingApprovalId?: string | undefined;
  readonly observationId?: string | undefined;
  readonly now?: string | undefined;
  readonly totalMs: number;
  readonly steps: readonly HaloBatchStepResult[];
  /** Concise per-step status summary suitable for returning directly to an LLM planner. */
  readonly text: string;
}

const decodeBatchSteps = Schema.decodeUnknownSync(HaloBatchStepsInput);
const isHaloError = Schema.is(HaloError);

const DENIED_ERROR_CODES = new Set<HaloError["code"]>([
  "approval_denied",
  "approval_expired",
  "guard_refused",
  "permission_denied",
]);

function classifyErrorStatus(code: HaloError["code"]): "error" | "denied" | "cancelled" {
  if (code === "cancelled") return "cancelled";
  if (DENIED_ERROR_CODES.has(code)) return "denied";
  return "error";
}

function describeStepLabel(step: HaloBatchStep): string {
  switch (step.kind) {
    case "click":
      return step.controlIndex !== undefined
        ? `click #${step.controlIndex}`
        : step.x !== undefined && step.y !== undefined
          ? `click (${Math.round(step.x)},${Math.round(step.y)})`
          : "click";
    case "click_element":
      return `click_element "${step.name.slice(0, 40)}"`;
    case "click_target":
      return `click_target "${step.target.slice(0, 40)}"`;
    case "type":
      // Zero-PII: never log typed text verbatim in batch status lines.
      return `type (${step.text.length} chars)`;
    case "key":
      return `key ${step.combo}`;
    case "scroll":
      return `scroll ${step.direction} ${step.amount}`;
    case "app":
      return `app ${step.action} ${step.name}`;
    case "wait":
      return `wait ${step.ms}ms`;
  }
}

/**
 * Validates a candidate batch upfront against strict bounds (1–10 steps, wait 50–2000 ms,
 * and schema validity for every step) before any step is allowed to execute.
 */
export function validateHaloBatchSteps(
  steps: readonly HaloBatchStep[],
): Effect.Effect<readonly HaloBatchStep[], HaloError> {
  if (!Array.isArray(steps) || steps.length === 0) {
    return Effect.fail(
      new HaloError({
        code: "bad_request",
        message: "Batch must contain at least 1 step.",
      }),
    );
  }
  if (steps.length > HALO_BATCH_MAX_STEPS) {
    return Effect.fail(
      new HaloError({
        code: "bad_request",
        message: `Batch exceeds maximum of ${HALO_BATCH_MAX_STEPS} steps (received ${steps.length}).`,
      }),
    );
  }

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== "object") {
      return Effect.fail(
        new HaloError({
          code: "bad_request",
          message: `Step ${i + 1} must be a valid step object.`,
        }),
      );
    }
    if (step.kind === "wait") {
      if (
        typeof step.ms !== "number" ||
        !Number.isInteger(step.ms) ||
        step.ms < HALO_BATCH_MIN_WAIT_MS ||
        step.ms > HALO_BATCH_MAX_WAIT_MS
      ) {
        return Effect.fail(
          new HaloError({
            code: "bad_request",
            message: `Step ${i + 1} wait duration must be an integer between ${HALO_BATCH_MIN_WAIT_MS} and ${HALO_BATCH_MAX_WAIT_MS} ms.`,
          }),
        );
      }
    }
  }

  return Effect.try({
    try: () => decodeBatchSteps({ steps }).steps,
    catch: () =>
      new HaloError({
        code: "bad_request",
        message: "One or more batch steps failed schema validation.",
      }),
  });
}

function waitWithAbort(ms: number, signal?: AbortSignal): Effect.Effect<void, HaloError> {
  if (signal?.aborted) {
    return Effect.fail(new HaloError({ code: "cancelled", message: "Batch cancelled." }));
  }
  if (!signal) {
    return Effect.sleep(Duration.millis(ms));
  }
  const abortEffect = Effect.callback<never, HaloError>((resume) => {
    if (signal.aborted) {
      resume(Effect.fail(new HaloError({ code: "cancelled", message: "Batch cancelled." })));
      return;
    }
    const onAbort = () => {
      resume(Effect.fail(new HaloError({ code: "cancelled", message: "Batch cancelled." })));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
  return Effect.raceFirst(Effect.sleep(Duration.millis(ms)), abortEffect);
}

function runSingleStep(
  step: HaloBatchStep,
  executors: HaloBatchStepExecutors,
  signal?: AbortSignal,
): Effect.Effect<HaloTextOutput, HaloError> {
  switch (step.kind) {
    case "click": {
      const { kind: _kind, ...input } = step;
      return executors.click(input);
    }
    case "click_element": {
      const { kind: _kind, ...input } = step;
      return executors.clickElement(input);
    }
    case "click_target": {
      const { kind: _kind, ...input } = step;
      return executors.clickTarget(input);
    }
    case "type": {
      const { kind: _kind, ...input } = step;
      return executors.type(input);
    }
    case "key": {
      const { kind: _kind, ...input } = step;
      return executors.key(input);
    }
    case "scroll": {
      const { kind: _kind, ...input } = step;
      return executors.scroll(input);
    }
    case "app": {
      const { kind: _kind, ...input } = step;
      return executors.app(input);
    }
    case "wait": {
      const waitEffect = executors.wait ? executors.wait(step.ms) : waitWithAbort(step.ms, signal);
      return waitEffect.pipe(Effect.as({ ok: true, text: `waited ${step.ms}ms` }));
    }
  }
}

function buildBatchSummaryText(params: {
  readonly ok: boolean;
  readonly totalSteps: number;
  readonly completedSteps: number;
  readonly stoppedAtIndex: number | null;
  readonly stopReason: HaloBatchStopReason;
  readonly errorCode?: HaloError["code"] | undefined;
  readonly errorMessage?: string | undefined;
  readonly totalMs: number;
  readonly steps: readonly HaloBatchStepResult[];
}): string {
  const lines: string[] = [];
  if (params.ok) {
    lines.push(
      `Executed ${params.completedSteps}/${params.totalSteps} steps in ${params.totalMs}ms.`,
    );
  } else {
    const failedStepNumber = (params.stoppedAtIndex ?? params.completedSteps) + 1;
    const reasonTag = params.errorCode ?? params.stopReason;
    const detail = params.errorMessage ? `: ${params.errorMessage}` : "";
    lines.push(`Stopped at step ${failedStepNumber}/${params.totalSteps} (${reasonTag})${detail}.`);
    if (params.completedSteps > 0) {
      const skipped = params.totalSteps - failedStepNumber;
      const skippedSuffix = skipped > 0 ? ` ${skipped} remaining step(s) skipped.` : "";
      lines.push(
        `Completed steps 1-${params.completedSteps} were NOT rolled back; do not replay them.${skippedSuffix}`,
      );
    }
  }

  for (const step of params.steps) {
    const statusSuffix =
      step.status === "ok" ? "ok" : `${step.status}${step.errorCode ? `:${step.errorCode}` : ""}`;
    lines.push(`${step.index + 1}. ${step.summary} -> ${statusSuffix} (${step.ms}ms)`);
  }

  return lines.join("\n");
}

/**
 * Executes a validated micro-batch of HALO steps sequentially.
 *
 * - Rejects malformed or out-of-bounds batches via the typed `HaloError` channel BEFORE step 0.
 * - Stops immediately on the first step error, approval denial, confirmation hold, or cancel.
 * - Never replays completed steps.
 * - Calls `options.observeNow()` at most ONCE at the end of the batch.
 */
export function executeHaloBatchSteps(
  rawSteps: readonly HaloBatchStep[],
  executors: HaloBatchStepExecutors,
  options: HaloBatchRunOptions = {},
): Effect.Effect<HaloBatchRunResult, HaloError> {
  return Effect.gen(function* () {
    const steps = yield* validateHaloBatchSteps(rawSteps);
    const batchStartedAt = yield* Clock.currentTimeMillis;

    const results: HaloBatchStepResult[] = [];
    let completedSteps = 0;
    let stoppedAtIndex: number | null = null;
    let stopReason: HaloBatchStopReason = "completed";
    let lastErrorCode: HaloError["code"] | undefined;
    let lastErrorMessage: string | undefined;
    let pendingApprovalId: string | undefined;
    let latestObservationId: string | undefined;

    const checkCancelled = (): boolean =>
      Boolean(options.signal?.aborted) || Boolean(options.isCancelled?.());

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]!;
      const label = describeStepLabel(step);

      if (checkCancelled()) {
        const entry: HaloBatchStepResult = {
          index,
          kind: step.kind,
          status: "cancelled",
          summary: label,
          ms: 0,
          errorCode: "cancelled",
          errorMessage: "Batch cancelled before step execution.",
        };
        results.push(entry);
        options.onStepComplete?.(entry);
        stoppedAtIndex = index;
        stopReason = "cancelled";
        lastErrorCode = "cancelled";
        lastErrorMessage = entry.errorMessage;
        break;
      }

      const stepStartedAt = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(runSingleStep(step, executors, options.signal));
      const stepEndedAt = yield* Clock.currentTimeMillis;
      const stepMs = Math.max(0, stepEndedAt - stepStartedAt);

      if (Exit.isSuccess(exit)) {
        const output = exit.value;
        if (output.observationId) {
          latestObservationId = output.observationId;
        }
        if (output.needsConfirmation || !output.ok) {
          const status: HaloBatchStepStatus = output.needsConfirmation
            ? "needs_confirmation"
            : "error";
          const entry: HaloBatchStepResult = {
            index,
            kind: step.kind,
            status,
            summary: label,
            ms: stepMs,
            ...(output.observationId ? { observationId: output.observationId } : {}),
            ...(output.pendingApprovalId ? { pendingApprovalId: output.pendingApprovalId } : {}),
            ...(output.text ? { errorMessage: output.text } : {}),
          };
          results.push(entry);
          options.onStepComplete?.(entry);
          stoppedAtIndex = index;
          stopReason = status;
          lastErrorMessage = output.text;
          pendingApprovalId = output.pendingApprovalId;
          break;
        }

        const entry: HaloBatchStepResult = {
          index,
          kind: step.kind,
          status: "ok",
          summary: label,
          ms: stepMs,
          ...(output.observationId ? { observationId: output.observationId } : {}),
        };
        results.push(entry);
        completedSteps += 1;
        options.onStepComplete?.(entry);
        continue;
      }

      // Extract typed HaloError failure or synthesize cancelled/internal error on interruption/defect.
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
      const wasInterrupted = exit.cause.reasons.some((reason) => reason._tag === "Interrupt");
      const haloError = isHaloError(failure)
        ? failure
        : new HaloError({
            code: wasInterrupted || checkCancelled() ? "cancelled" : "internal",
            message:
              wasInterrupted || checkCancelled()
                ? "Batch cancelled."
                : "Batch step failed unexpectedly.",
          });
      const status = classifyErrorStatus(haloError.code);
      const entry: HaloBatchStepResult = {
        index,
        kind: step.kind,
        status,
        summary: label,
        ms: stepMs,
        errorCode: haloError.code,
        errorMessage: haloError.message,
      };
      results.push(entry);
      options.onStepComplete?.(entry);
      stoppedAtIndex = index;
      stopReason = status;
      lastErrorCode = haloError.code;
      lastErrorMessage = haloError.message;
      break;
    }

    const ok = stopReason === "completed";
    let nowLine: string | undefined;
    const shouldObserve =
      options.observeNow !== undefined &&
      !checkCancelled() &&
      (ok || (Boolean(options.observeOnFailure) && completedSteps > 0));

    if (shouldObserve && options.observeNow) {
      const obsExit = yield* Effect.exit(options.observeNow());
      if (Exit.isSuccess(obsExit) && obsExit.value) {
        nowLine = obsExit.value;
      }
    }

    const batchEndedAt = yield* Clock.currentTimeMillis;
    const totalMs = Math.max(0, batchEndedAt - batchStartedAt);

    const text = buildBatchSummaryText({
      ok,
      totalSteps: steps.length,
      completedSteps,
      stoppedAtIndex,
      stopReason,
      errorCode: lastErrorCode,
      errorMessage: lastErrorMessage,
      totalMs,
      steps: results,
    });

    return {
      ok,
      totalSteps: steps.length,
      completedSteps,
      stoppedAtIndex,
      stopReason,
      ...(lastErrorCode ? { errorCode: lastErrorCode } : {}),
      ...(lastErrorMessage ? { errorMessage: lastErrorMessage } : {}),
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
      ...(latestObservationId ? { observationId: latestObservationId } : {}),
      ...(nowLine ? { now: nowLine } : {}),
      totalMs,
      steps: results,
      text,
    };
  });
}

/** Converts a `HaloBatchRunResult` directly into the standard `HaloTextOutput` MCP contract. */
export function toHaloBatchTextOutput(result: HaloBatchRunResult): HaloTextOutput {
  return {
    ok: result.ok,
    text: result.text,
    ...(result.observationId ? { observationId: result.observationId } : {}),
    ...(result.now ? { now: result.now } : {}),
    ...(result.stopReason === "needs_confirmation" ? { needsConfirmation: true } : {}),
    ...(result.pendingApprovalId ? { pendingApprovalId: result.pendingApprovalId } : {}),
  };
}
