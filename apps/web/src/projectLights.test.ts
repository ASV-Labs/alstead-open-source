import { describe, expect, it } from "vite-plus/test";

import { countNeedsYou, otherProjectsNeedYou, projectLightsByKey } from "./projectLights";

const thread = (projectId: string, over: Record<string, unknown> = {}) =>
  ({
    environmentId: "env-1",
    projectId,
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null },
    settledOverride: null,
    snoozedUntil: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
    lastVisitedAt: null,
    ...over,
  }) as never;

const group = (projectKey: string, ...projectIds: string[]) => ({
  projectKey,
  memberProjectRefs: projectIds.map((projectId) => ({
    environmentId: "env-1",
    projectId,
  })) as never,
});

describe("project lights", () => {
  it("lights a project with its most urgent thread, across grouped projects", () => {
    const lights = projectLightsByKey(
      [group("notes", "p1", "p2"), group("site", "p3"), group("quiet", "p4")],
      [
        thread("p1", { runtime: { status: "running" } }),
        thread("p2", { hasPendingApprovals: true }),
        thread("p3", { runtime: { status: "running" } }),
        thread("p4"),
      ],
    );
    expect(lights.get("notes")?.kind).toBe("approval");
    expect(lights.get("site")?.kind).toBe("working");
    expect(lights.has("quiet")).toBe(false);
  });

  it("leaves out subagents, settled, snoozed and archived threads", () => {
    const now = Date.parse("2026-12-09T12:00:00.000Z");
    const lights = projectLightsByKey(
      [group("notes", "p1")],
      [
        thread("p1", { hasPendingApprovals: true, lineage: { relationshipToParent: "subagent" } }),
        thread("p1", { hasPendingApprovals: true, settledOverride: "settled" }),
        thread("p1", { hasPendingApprovals: true, snoozedUntil: "2026-12-09T13:00:00.000Z" }),
        thread("p1", { hasPendingApprovals: true, archivedAt: "2026-12-01T00:00:00.000Z" }),
      ],
      now,
    );
    expect(lights.has("notes")).toBe(false);
  });

  it("flags other projects only when one of them needs you", () => {
    const lights = projectLightsByKey(
      [group("notes", "p1"), group("site", "p2")],
      [
        thread("p1", { hasPendingUserInput: true }),
        thread("p2", { runtime: { status: "running" } }),
      ],
    );
    expect(otherProjectsNeedYou(lights, "site")?.kind).toBe("input");
    expect(otherProjectsNeedYou(lights, "notes")).toBeNull();
    expect(otherProjectsNeedYou(lights, null)).toBeNull();
  });

  it("counts threads blocked on you, not unseen finishes or work in progress", () => {
    expect(
      countNeedsYou([
        thread("p1", { hasPendingApprovals: true }),
        thread("p1", { hasPendingUserInput: true }),
        thread("p2", { runtime: { status: "failed" } }),
        thread("p2", { runtime: { status: "running" } }),
        thread("p2", {
          latestRun: { completedAt: "2026-12-09T10:00:00.000Z" },
          lastVisitedAt: "2026-12-09T09:00:00.000Z",
        }),
        thread("p2", { hasPendingApprovals: true, settledOverride: "settled" }),
      ]),
    ).toBe(3);
  });
});
