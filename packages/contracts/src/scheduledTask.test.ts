import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTask,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertInput,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";

const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);
const decodeTask = Schema.decodeUnknownSync(ScheduledTask);
const decodeUpsertInput = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);

describe("ScheduledTaskSchedule", () => {
  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
  });

  it("still rejects corrupt non-positive persisted intervals", () => {
    expect(() => decodeSchedule({ type: "interval", everyMs: 0 })).toThrow();
  });
});

describe("ScheduledTaskUpsertSchedule", () => {
  it("accepts interval schedules at the one-minute minimum", () => {
    expect(
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
    });
  });

  it("rejects interval schedules more frequent than once per minute", () => {
    expect(() =>
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toThrow();
  });
});

describe("ScheduledTask gateScript", () => {
  const baseUpsert = {
    title: "Check PRs",
    prompt: "Review open PRs",
    enabled: true,
    schedule: { type: "interval", everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS },
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
  };

  const baseTask = {
    ...baseUpsert,
    id: "task-1",
    threadId: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-09-09T12:00:00.000Z",
    updatedAt: "2026-09-09T12:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };

  it("accepts omitted, null, and trimmed non-empty gateScript values", () => {
    expect(decodeUpsertInput(baseUpsert).gateScript).toBeUndefined();
    expect(decodeUpsertInput({ ...baseUpsert, gateScript: null }).gateScript).toBeNull();
    expect(
      decodeUpsertInput({ ...baseUpsert, gateScript: "  test -f .trigger  " }).gateScript,
    ).toBe("test -f .trigger");

    expect(decodeTask(baseTask).gateScript).toBeUndefined();
    expect(decodeTask({ ...baseTask, gateScript: null }).gateScript).toBeNull();
    expect(decodeTask({ ...baseTask, gateScript: "git status --porcelain" }).gateScript).toBe(
      "git status --porcelain",
    );
  });

  it("rejects whitespace-only gateScript values", () => {
    expect(() => decodeUpsertInput({ ...baseUpsert, gateScript: "   " })).toThrow();
    expect(() => decodeTask({ ...baseTask, gateScript: "" })).toThrow();
  });

  it("accepts skipped lastRunStatus for gate-skipped scheduled tasks", () => {
    expect(decodeTask({ ...baseTask, lastRunStatus: "skipped" }).lastRunStatus).toBe("skipped");
  });
});
