// @vitest-environment jsdom
import { EnvironmentId, type CoworkProjectPolicy } from "@t3tools/contracts";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => {
  let phase: "connecting" | "connected" = "connecting";
  const listeners = new Set<() => void>();
  return {
    getPhase: () => phase,
    setPhase: (next: "connecting" | "connected") => {
      phase = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listPolicies: vi.fn(),
    listSessions: vi.fn(),
    listEscalations: vi.fn(),
    unusedCmd: vi.fn(async () => ({ _tag: "Failure", cause: "unused" })),
  };
});

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-cowork-reconnect"),
  useEnvironment: () => {
    const phase = useSyncExternalStore(mockState.subscribe, mockState.getPhase, mockState.getPhase);
    return { connection: { phase } };
  },
}));

vi.mock("~/state/entities", () => ({
  useProjects: () => [],
}));

vi.mock("~/state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/session")>();
  return {
    ...actual,
    useEnvironmentScope: () => true,
  };
});

vi.mock("~/lib/coworkPrefs", () => ({
  coworkListPoliciesCommand: "cowork:list-policies",
  coworkUpsertPolicyCommand: "cowork:upsert-policy",
  coworkListGuestSessionsCommand: "cowork:list-guest-sessions",
  coworkFreezeGuestSessionCommand: "cowork:freeze-guest-session",
  coworkRevokeGuestSessionCommand: "cowork:revoke-guest-session",
  coworkListEscalationsCommand: "cowork:list-escalations",
  coworkResolveEscalationCommand: "cowork:resolve-escalation",
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "cowork:list-policies") return mockState.listPolicies;
    if (command === "cowork:list-guest-sessions") return mockState.listSessions;
    if (command === "cowork:list-escalations") return mockState.listEscalations;
    return mockState.unusedCmd;
  },
}));

import { CoworkSettingsSection } from "./CoworkSettingsSection";

const envId = EnvironmentId.make("env-cowork-reconnect");

const samplePolicy: CoworkProjectPolicy = {
  projectCwd: "/workspace/alstead",
  projectName: "Alstead",
  agentHandle: "@alstead",
  accessTier: "L2",
  publishedSummary: "Loaded after connect",
  allowedHandles: ["@alice"],
  preferLocalModel: true,
  enforceOutboundScrubber: true,
  dailyQueryCapPerCaller: 50,
  defaultLeaseHours: 8,
  updatedAt: "2026-12-13T10:00:00.000Z",
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("CoworkSettingsSection WS cold-load retry (P1-9a)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockState.setPhase("connecting");
    mockState.listPolicies.mockReset();
    mockState.listSessions.mockReset();
    mockState.listEscalations.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("avoids pre-connect errors and loads Co-Work state automatically once connected", async () => {
    mockState.listPolicies.mockResolvedValue({ _tag: "Success", value: [samplePolicy] });
    mockState.listSessions.mockResolvedValue({ _tag: "Success", value: [] });
    mockState.listEscalations.mockResolvedValue({ _tag: "Success", value: [] });

    const element = (
      <CoworkSettingsSection
        environmentId={envId}
        projectsOverride={[{ cwd: "/workspace/alstead", name: "Alstead" }]}
      />
    );

    await act(async () => {
      root.render(element);
      await flushMicrotasks();
    });

    // While connecting, no premature RPC and no "is not connected." error banner.
    expect(mockState.listPolicies).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("is not connected");

    // Once connected, automatically fetches policies, sessions, and escalations.
    await act(async () => {
      mockState.setPhase("connected");
      await flushMicrotasks();
    });

    expect(mockState.listPolicies).toHaveBeenCalledTimes(1);
    expect(mockState.listSessions).toHaveBeenCalledTimes(1);
    expect(mockState.listEscalations).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Loaded after connect");
    expect(container.textContent).not.toContain("is not connected");
  });
});
