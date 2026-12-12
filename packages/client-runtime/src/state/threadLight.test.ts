import { describe, expect, it } from "vite-plus/test";

import {
  mostUrgentLight,
  resolveThreadLight,
  threadLightOf,
  type ThreadLightInput,
} from "./threadLight.ts";

// Only the fields the light reads.
const thread = (over: Partial<Record<keyof ThreadLightInput, unknown>> = {}) =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
    ...over,
  }) as unknown as ThreadLightInput;

describe("thread lights", () => {
  it("ranks blocked-on-you above everything, then failures, then work", () => {
    expect(
      resolveThreadLight(thread({ hasPendingApprovals: true, runtime: { status: "running" } }))
        .kind,
    ).toBe("approval");
    expect(resolveThreadLight(thread({ hasPendingUserInput: true })).kind).toBe("input");
    expect(resolveThreadLight(thread({ runtime: { status: "running" } })).kind).toBe("working");
    expect(resolveThreadLight(thread({ runtime: { status: "starting" } })).kind).toBe("working");
    expect(resolveThreadLight(thread({ runtime: { status: "failed" } })).kind).toBe("failed");
    expect(
      resolveThreadLight(thread({ runtime: { status: "failed", lastErrorClass: "usage_limit" } }))
        .kind,
    ).toBe("limited");
  });

  it("is green only for a finish the user hasn't seen, and never for a never-opened thread", () => {
    const run = { completedAt: "2026-12-09T10:00:00.000Z" };
    expect(
      resolveThreadLight(thread({ latestRun: run, lastVisitedAt: "2026-12-09T09:00:00.000Z" }))
        .kind,
    ).toBe("done");
    expect(
      resolveThreadLight(thread({ latestRun: run, lastVisitedAt: "2026-12-09T11:00:00.000Z" }))
        .kind,
    ).toBe("idle");
    expect(resolveThreadLight(thread({ latestRun: run, lastVisitedAt: null })).kind).toBe("idle");
  });

  it("counts approval, input, failed and limited as needing you", () => {
    for (const kind of ["approval", "input", "failed", "limited"] as const) {
      expect(threadLightOf(kind).needsYou).toBe(true);
    }
    for (const kind of ["working", "waiting", "done", "idle"] as const) {
      expect(threadLightOf(kind).needsYou).toBe(false);
    }
  });

  it("gives a project its most urgent thread's light, and none when all are idle", () => {
    expect(
      mostUrgentLight([threadLightOf("done"), threadLightOf("working"), threadLightOf("input")])
        ?.kind,
    ).toBe("input");
    expect(mostUrgentLight([threadLightOf("failed"), threadLightOf("working")])?.kind).toBe(
      "failed",
    );
    expect(mostUrgentLight([threadLightOf("idle"), threadLightOf("waiting")])).toBeNull();
    expect(mostUrgentLight([])).toBeNull();
  });
});
