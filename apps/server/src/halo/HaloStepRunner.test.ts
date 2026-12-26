import { HaloError, type HaloTextOutput } from "@alstead/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  HALO_BATCH_MAX_STEPS,
  HALO_BATCH_MAX_WAIT_MS,
  HALO_BATCH_MIN_WAIT_MS,
  executeHaloBatchSteps,
  toHaloBatchTextOutput,
  validateHaloBatchSteps,
  type HaloBatchStep,
  type HaloBatchStepExecutors,
  type HaloBatchStepResult,
} from "./HaloStepRunner.ts";

function makeStubExecutors(
  overrides: Partial<HaloBatchStepExecutors> = {},
  log: string[] = [],
): HaloBatchStepExecutors {
  const ok = (tag: string, advanceMs = 10, extra: Partial<HaloTextOutput> = {}) =>
    Effect.gen(function* () {
      log.push(tag);
      yield* TestClock.adjust(`${advanceMs} millis`);
      return { ok: true, text: `${tag} ok`, ...extra };
    });

  return {
    click: (input) => ok(`click:${input.x ?? input.controlIndex ?? "?"}`),
    clickElement: (input) => ok(`click_element:${input.name}`),
    clickTarget: (input) => ok(`click_target:${input.target}`, 15, { observationId: "obs-1" }),
    type: (input) => ok(`type:${input.text.length}`),
    key: (input) => ok(`key:${input.combo}`),
    scroll: (input) => ok(`scroll:${input.direction}:${input.amount}`),
    app: (input) => ok(`app:${input.action}:${input.name}`),
    ...overrides,
  };
}

describe("HaloStepRunner", () => {
  it.effect(
    "executes all supported step kinds sequentially, tracks per-step timing, redacts typed PII, and invokes observeNow ONCE at the end",
    () =>
      Effect.gen(function* () {
        const log: string[] = [];
        let observeCalls = 0;
        const stepCallbacks: HaloBatchStepResult[] = [];
        const executors = makeStubExecutors({}, log);

        const steps: HaloBatchStep[] = [
          { kind: "app", action: "focus", name: "Safari" },
          { kind: "click_target", target: "Search input" },
          { kind: "type", text: "super secret query" },
          { kind: "wait", ms: 250 },
          { kind: "key", combo: "Return" },
          { kind: "scroll", direction: "down", amount: 5 },
          { kind: "click_element", name: "Next" },
          { kind: "click", x: 120, y: 240, button: "left" },
        ];

        const beforeWait = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          executeHaloBatchSteps(steps, executors, {
            observeNow: () =>
              Effect.sync(() => {
                observeCalls += 1;
                return 'now: app=Safari | focused=text "Search" | under_pointer=button "Next"';
              }),
            onStepComplete: (res) => {
              stepCallbacks.push(res);
              if (res.index === 2) {
                Deferred.doneUnsafe(beforeWait, Exit.void);
              }
            },
          }),
        );

        // Wait until step 2 finishes and the fiber enters step 3 (wait 250ms), then advance virtual clock.
        yield* Deferred.await(beforeWait);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("250 millis");
        const result = yield* Fiber.join(fiber);

        expect(result.ok).toBe(true);
        expect(result.totalSteps).toBe(8);
        expect(result.completedSteps).toBe(8);
        expect(result.stoppedAtIndex).toBeNull();
        expect(result.stopReason).toBe("completed");
        expect(observeCalls).toBe(1);
        expect(result.now).toContain("now: app=Safari");
        expect(result.observationId).toBe("obs-1");
        expect(result.steps).toHaveLength(8);
        expect(stepCallbacks).toHaveLength(8);

        // Strict sequential execution order
        expect(log).toEqual([
          "app:focus:Safari",
          "click_target:Search input",
          "type:18",
          "key:Return",
          "scroll:down:5",
          "click_element:Next",
          "click:120",
        ]);

        // Wait step measured deterministically via TestClock
        expect(result.steps[3]?.kind).toBe("wait");
        expect(result.steps[3]?.ms).toBe(250);
        expect(result.totalMs).toBeGreaterThanOrEqual(250);

        // Zero-PII: raw typed text must NEVER leak into batch status summary
        expect(result.text).not.toContain("super secret query");
        expect(result.text).toContain("type (18 chars) -> ok");
        expect(result.text).toContain("Executed 8/8 steps");

        const toolOutput = toHaloBatchTextOutput(result);
        expect(toolOutput.ok).toBe(true);
        expect(toolOutput.now).toBe(result.now);
        expect(toolOutput.observationId).toBe("obs-1");
      }),
  );

  it.effect(
    "enforces strict batch bounds (empty, >10 steps, wait <50ms or >2000ms, non-integer wait) before running step 0",
    () =>
      Effect.gen(function* () {
        const log: string[] = [];
        const executors = makeStubExecutors({}, log);

        const emptyExit = yield* Effect.exit(executeHaloBatchSteps([], executors));
        expect(Exit.isFailure(emptyExit)).toBe(true);

        const elevenSteps: HaloBatchStep[] = Array.from(
          { length: HALO_BATCH_MAX_STEPS + 1 },
          () => ({
            kind: "key" as const,
            combo: "Tab",
          }),
        );
        const tooManyExit = yield* Effect.exit(executeHaloBatchSteps(elevenSteps, executors));
        expect(Exit.isFailure(tooManyExit)).toBe(true);

        const waitTooShort = yield* Effect.exit(
          validateHaloBatchSteps([{ kind: "wait", ms: HALO_BATCH_MIN_WAIT_MS - 1 }]),
        );
        expect(Exit.isFailure(waitTooShort)).toBe(true);

        const waitTooLong = yield* Effect.exit(
          validateHaloBatchSteps([{ kind: "wait", ms: HALO_BATCH_MAX_WAIT_MS + 1 }]),
        );
        expect(Exit.isFailure(waitTooLong)).toBe(true);

        const waitFloat = yield* Effect.exit(validateHaloBatchSteps([{ kind: "wait", ms: 120.5 }]));
        expect(Exit.isFailure(waitFloat)).toBe(true);

        // Valid batch with an invalid final step MUST fail BEFORE executing step 0
        const partialInvalid = yield* Effect.exit(
          executeHaloBatchSteps(
            [
              { kind: "key", combo: "Tab" },
              { kind: "wait", ms: 9_999 },
            ],
            executors,
          ),
        );
        expect(Exit.isFailure(partialInvalid)).toBe(true);
        expect(log).toEqual([]);
      }),
  );

  it.effect(
    "stops immediately on approval denial / guard refusal, never replays completed steps, and skips remaining steps",
    () =>
      Effect.gen(function* () {
        const log: string[] = [];
        let observeCalls = 0;
        const executors = makeStubExecutors(
          {
            clickElement: (input) =>
              Effect.gen(function* () {
                log.push(`click_element:${input.name}`);
                return yield* new HaloError({
                  code: "approval_denied",
                  message: "User denied clicking Send.",
                });
              }),
          },
          log,
        );

        const steps: HaloBatchStep[] = [
          { kind: "click_target", target: "Message field" },
          { kind: "type", text: "Hi team" },
          { kind: "click_element", name: "Send" },
          { kind: "key", combo: "Escape" },
        ];

        const result = yield* executeHaloBatchSteps(steps, executors, {
          observeNow: () =>
            Effect.sync(() => {
              observeCalls += 1;
              return "now: app=Mail";
            }),
        });

        expect(result.ok).toBe(false);
        expect(result.completedSteps).toBe(2);
        expect(result.stoppedAtIndex).toBe(2);
        expect(result.stopReason).toBe("denied");
        expect(result.errorCode).toBe("approval_denied");
        expect(result.steps).toHaveLength(3);
        expect(log).toEqual(["click_target:Message field", "type:7", "click_element:Send"]);
        // observeNow skipped by default on failure
        expect(observeCalls).toBe(0);
        expect(result.text).toContain(
          "Completed steps 1-2 were NOT rolled back; do not replay them.",
        );
        expect(result.text).toContain("1 remaining step(s) skipped.");
      }),
  );

  it.effect(
    "stops immediately when an executor returns needsConfirmation and exposes pendingApprovalId",
    () =>
      Effect.gen(function* () {
        const log: string[] = [];
        const executors = makeStubExecutors(
          {
            clickTarget: (input) =>
              Effect.sync(() => {
                log.push(`click_target:${input.target}`);
                return {
                  ok: false,
                  text: "Confirmation required for Pay button",
                  needsConfirmation: true,
                  pendingApprovalId: "appr-99",
                };
              }),
          },
          log,
        );

        const result = yield* executeHaloBatchSteps(
          [
            { kind: "app", action: "focus", name: "Safari" },
            { kind: "click_target", target: "Pay" },
            { kind: "key", combo: "Return" },
          ],
          executors,
        );

        expect(result.ok).toBe(false);
        expect(result.completedSteps).toBe(1);
        expect(result.stoppedAtIndex).toBe(1);
        expect(result.stopReason).toBe("needs_confirmation");
        expect(result.pendingApprovalId).toBe("appr-99");
        expect(log).toEqual(["app:focus:Safari", "click_target:Pay"]);

        const toolOutput = toHaloBatchTextOutput(result);
        expect(toolOutput.needsConfirmation).toBe(true);
        expect(toolOutput.pendingApprovalId).toBe("appr-99");
      }),
  );

  it.effect(
    "aborts immediately before a step and mid-wait when AbortSignal fires, without invoking observeNow",
    () => {
      const controller = new AbortController();
      return Effect.gen(function* () {
        const log: string[] = [];
        let observeCalls = 0;
        const executors = makeStubExecutors({}, log);

        const afterStep0 = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          executeHaloBatchSteps(
            [
              { kind: "key", combo: "Tab" },
              { kind: "wait", ms: 2_000 },
              { kind: "key", combo: "Escape" },
            ],
            executors,
            {
              signal: controller.signal,
              observeNow: () =>
                Effect.sync(() => {
                  observeCalls += 1;
                  return "now: should-not-run";
                }),
              observeOnFailure: true,
              onStepComplete: (res) => {
                if (res.index === 0) {
                  Deferred.doneUnsafe(afterStep0, Exit.void);
                }
              },
            },
          ),
        );

        // Wait until step 0 finishes and step 1 (wait 2000ms) begins, then abort mid-wait.
        yield* Deferred.await(afterStep0);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("100 millis");
        controller.abort();
        const result = yield* Fiber.join(fiber);

        expect(result.ok).toBe(false);
        expect(result.completedSteps).toBe(1);
        expect(result.stoppedAtIndex).toBe(1);
        expect(result.stopReason).toBe("cancelled");
        expect(result.errorCode).toBe("cancelled");
        expect(log).toEqual(["key:Tab"]);
        // Never call observeNow when cancelled even if observeOnFailure is true
        expect(observeCalls).toBe(0);
      });
    },
  );

  it.effect(
    "classifies Effect fiber interruption during a step as cancelled rather than internal",
    () =>
      Effect.gen(function* () {
        const log: string[] = [];
        const executors = makeStubExecutors(
          {
            key: () => Effect.interrupt,
          },
          log,
        );

        const result = yield* executeHaloBatchSteps(
          [
            { kind: "app", action: "focus", name: "Safari" },
            { kind: "key", combo: "Escape" },
            { kind: "scroll", direction: "down", amount: 3 },
          ],
          executors,
        );

        expect(result.ok).toBe(false);
        expect(result.completedSteps).toBe(1);
        expect(result.stoppedAtIndex).toBe(1);
        expect(result.stopReason).toBe("cancelled");
        expect(result.errorCode).toBe("cancelled");
        expect(log).toEqual(["app:focus:Safari"]);
      }),
  );

  it.effect(
    "supports optional observeOnFailure for non-cancelled partial progress and tolerates observeNow errors gracefully",
    () =>
      Effect.gen(function* () {
        const executors = makeStubExecutors({
          key: () =>
            Effect.fail(new HaloError({ code: "stale_frame", message: "Window moved mid-batch." })),
        });

        const observedResult = yield* executeHaloBatchSteps(
          [
            { kind: "app", action: "focus", name: "Notes" },
            { kind: "key", combo: "cmd+n" },
          ],
          executors,
          {
            observeOnFailure: true,
            observeNow: () => Effect.succeed("now: app=Notes | focused=text"),
          },
        );
        expect(observedResult.ok).toBe(false);
        expect(observedResult.completedSteps).toBe(1);
        expect(observedResult.now).toBe("now: app=Notes | focused=text");

        // Transient observeNow failure after all steps succeeded must NOT flip ok to false
        const okExecutors = makeStubExecutors();
        const resilientResult = yield* executeHaloBatchSteps(
          [{ kind: "key", combo: "Escape" }],
          okExecutors,
          {
            observeNow: () =>
              Effect.fail(new HaloError({ code: "timeout", message: "AX read timed out" })),
          },
        );
        expect(resilientResult.ok).toBe(true);
        expect(resilientResult.completedSteps).toBe(1);
        expect(resilientResult.now).toBeUndefined();
      }),
  );
});
