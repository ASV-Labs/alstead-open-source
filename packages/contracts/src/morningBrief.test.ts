import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  clientRpcRequiredScopes,
  DEFAULT_MORNING_BRIEF_POLICY,
  MORNING_BRIEF_WS_METHODS,
  MorningBriefAction,
  MorningBriefProjectPulse,
  MorningBriefSchedulePolicy,
  MorningBriefSchedulePolicyPatch,
  MorningBriefSnapshot,
  MorningBriefStateResponse,
  ProjectId,
  WsClientRpcGroup,
  WsRpcGroup,
  WsWorkshopRpcGroup,
} from "./index.ts";

describe("morningBrief contracts", () => {
  it("exposes opt-in, $0 local-only defaults in DEFAULT_MORNING_BRIEF_POLICY", () => {
    expect(DEFAULT_MORNING_BRIEF_POLICY).toEqual({
      enabled: false,
      runHourLocal: 3,
      maxProjects: 6,
      localOnly: true,
      autoUnloadAfterRun: true,
    });

    const decode = Schema.decodeUnknownSync(MorningBriefSchedulePolicy);
    expect(decode(DEFAULT_MORNING_BRIEF_POLICY)).toEqual(DEFAULT_MORNING_BRIEF_POLICY);
  });

  it("enforces bounds and integer constraints on schedule policy and patches", () => {
    const decodePolicy = Schema.decodeUnknownSync(MorningBriefSchedulePolicy);
    const decodePatch = Schema.decodeUnknownSync(MorningBriefSchedulePolicyPatch);

    expect(
      decodePolicy({
        enabled: true,
        runHourLocal: 0,
        maxProjects: 1,
        localOnly: true,
        autoUnloadAfterRun: true,
      }),
    ).toMatchObject({ runHourLocal: 0, maxProjects: 1 });

    expect(
      decodePolicy({
        enabled: true,
        runHourLocal: 23,
        maxProjects: 20,
        localOnly: true,
        autoUnloadAfterRun: false,
      }),
    ).toMatchObject({ runHourLocal: 23, maxProjects: 20, localOnly: true });

    // Security invariant (F-11): callers can NEVER disable localOnly over RPC or policy decode
    expect(() =>
      decodePolicy({
        ...DEFAULT_MORNING_BRIEF_POLICY,
        localOnly: false,
      }),
    ).toThrow();
    expect(() => decodePatch({ localOnly: false })).toThrow();
    expect(decodePatch({ localOnly: true })).toEqual({ localOnly: true });

    expect(decodePatch({ enabled: true, runHourLocal: 4 })).toEqual({
      enabled: true,
      runHourLocal: 4,
    });

    for (const invalidHour of [-1, 24, 3.5, Number.NaN]) {
      expect(() =>
        decodePolicy({
          ...DEFAULT_MORNING_BRIEF_POLICY,
          runHourLocal: invalidHour,
        }),
      ).toThrow();
      expect(() => decodePatch({ runHourLocal: invalidHour })).toThrow();
    }

    for (const invalidMax of [0, -2, 21, 2.5]) {
      expect(() =>
        decodePolicy({
          ...DEFAULT_MORNING_BRIEF_POLICY,
          maxProjects: invalidMax,
        }),
      ).toThrow();
      expect(() => decodePatch({ maxProjects: invalidMax })).toThrow();
    }
  });

  it("validates MorningBriefSnapshot and enforces the literal costUsd === 0 invariant", () => {
    const decodeSnapshot = Schema.decodeUnknownSync(MorningBriefSnapshot);
    const decodeState = Schema.decodeUnknownSync(MorningBriefStateResponse);
    const decodeAction = Schema.decodeUnknownSync(MorningBriefAction);
    const decodePulse = Schema.decodeUnknownSync(MorningBriefProjectPulse);

    const pulse = decodePulse({
      projectId: ProjectId.make("proj_alpha"),
      projectName: "Alpha",
      cwd: "/workspace/alpha",
      branch: "main",
      commitsLast24h: 3,
      dirtyFileCount: 2,
      recentSubjects: ["feat: add morning brief", "fix: unload local model"],
      openBoardCards: 1,
    });
    expect(pulse.commitsLast24h).toBe(3);

    const action = decodeAction({
      id: "act_dirty_proj_alpha",
      title: "Review dirty changes in Alpha",
      description: "2 uncommitted files on branch main.",
      prompt: "Review uncommitted changes in Alpha and suggest next steps.",
      projectId: ProjectId.make("proj_alpha"),
      lane: "code",
    });
    expect(action.lane).toBe("code");

    const snapshot = decodeSnapshot({
      briefId: "brief_20261212_001",
      generatedAt: "2026-12-12T08:00:00.000Z",
      dismissedAt: null,
      mode: "local-llm",
      modelUsed: "qwen3:8b",
      engine: "Ollama",
      costUsd: 0,
      headline: "Morning Desk Brief: 1 active project · 3 commits (24h)",
      summary: "- Alpha (main): 3 commits, 2 uncommitted files, 1 open board card.",
      projects: [pulse],
      actions: [action],
      durationMs: 412,
      unloadedAfterRun: true,
      fallbackReason: null,
    });
    expect(snapshot.costUsd).toBe(0);
    expect(snapshot.unloadedAfterRun).toBe(true);
    expect(snapshot.fallbackReason).toBeNull();

    const offlineSnapshot = decodeSnapshot({
      ...snapshot,
      mode: "deterministic-offline",
      modelUsed: null,
      engine: null,
      unloadedAfterRun: false,
      fallbackReason: "No running loopback local inference server found.",
    });
    expect(offlineSnapshot.fallbackReason).toBe(
      "No running loopback local inference server found.",
    );

    expect(
      decodeState({
        policy: DEFAULT_MORNING_BRIEF_POLICY,
        latest: snapshot,
      }).latest?.briefId,
    ).toBe("brief_20261212_001");

    expect(
      decodeState({
        policy: DEFAULT_MORNING_BRIEF_POLICY,
        latest: null,
      }).latest,
    ).toBeNull();

    // Negative security/cost invariant tests
    expect(() =>
      decodeSnapshot({
        ...snapshot,
        costUsd: 0.01,
      }),
    ).toThrow();

    expect(() =>
      decodeSnapshot({
        ...snapshot,
        mode: "cloud-llm",
      }),
    ).toThrow();
  });

  it("wires MORNING_BRIEF_WS_METHODS into WsWorkshopRpcGroup, WsRpcGroup, and WsClientRpcGroup with proper scopes", () => {
    expect(MORNING_BRIEF_WS_METHODS).toEqual({
      morningBriefGetLatest: "morningBrief.getLatest",
      morningBriefGenerateNow: "morningBrief.generateNow",
      morningBriefUpdatePolicy: "morningBrief.updatePolicy",
      morningBriefDismiss: "morningBrief.dismiss",
    });

    const workshopMethods = new Set(WsWorkshopRpcGroup.requests.keys());
    const serverMethods = new Set(WsRpcGroup.requests.keys());
    const clientMethods = new Set(WsClientRpcGroup.requests.keys());

    for (const method of Object.values(MORNING_BRIEF_WS_METHODS)) {
      expect(workshopMethods.has(method)).toBe(true);
      expect(serverMethods.has(method)).toBe(true);
      expect(clientMethods.has(method)).toBe(true);
    }

    expect(clientRpcRequiredScopes(MORNING_BRIEF_WS_METHODS.morningBriefGetLatest, {})).toEqual([
      AuthOrchestrationReadScope,
    ]);
    for (const operateMethod of [
      MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow,
      MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy,
      MORNING_BRIEF_WS_METHODS.morningBriefDismiss,
    ]) {
      expect(clientRpcRequiredScopes(operateMethod, {})).toEqual([AuthOrchestrationOperateScope]);
    }
  });
});
