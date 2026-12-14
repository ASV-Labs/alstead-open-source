// @vitest-environment jsdom
import {
  DEFAULT_MORNING_BRIEF_POLICY,
  EnvironmentId,
  ProjectId,
  type MorningBriefSnapshot,
  type MorningBriefStateResponse,
} from "@t3tools/contracts";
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
    getLatest: vi.fn(),
    unusedCmd: vi.fn(async () => ({ _tag: "Failure", cause: "unused" })),
  };
});

vi.mock("../../state/environments", () => ({
  useEnvironment: () => {
    const phase = useSyncExternalStore(mockState.subscribe, mockState.getPhase, mockState.getPhase);
    return { connection: { phase } };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_command: unknown, options?: { label?: string }) => {
    if (options?.label === "read morning desk brief") {
      return mockState.getLatest;
    }
    return mockState.unusedCmd;
  },
}));

import { MorningDeskBriefCard } from "./MorningDeskBriefCard";

const envId = EnvironmentId.make("env-morning-brief-reconnect");

const sampleBrief: MorningBriefSnapshot = {
  briefId: "brief_reconnect_01",
  generatedAt: "2026-12-13T08:00:00.000Z",
  dismissedAt: null,
  mode: "local-llm",
  modelUsed: "qwen3.5-9b-quick:q4km",
  engine: "Ollama",
  costUsd: 0,
  headline: "Reconnected morning desk brief ready",
  summary: "Loaded automatically once WebSocket became connected.",
  projects: [
    {
      projectId: ProjectId.make("proj-1"),
      projectName: "Alstead",
      cwd: "/workspace/alstead",
      branch: "main",
      commitsLast24h: 2,
      dirtyFileCount: 0,
      recentSubjects: ["fix: reconnect race"],
      openBoardCards: 1,
    },
  ],
  actions: [],
  durationMs: 320,
  unloadedAfterRun: true,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("MorningDeskBriefCard WS cold-load retry (P1-9a)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockState.setPhase("connecting");
    mockState.getLatest.mockReset();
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

  it("defers getLatest until connected and populates the brief once the environment connects", async () => {
    const response: MorningBriefStateResponse = {
      policy: DEFAULT_MORNING_BRIEF_POLICY,
      latest: sampleBrief,
    };
    mockState.getLatest.mockResolvedValue({ _tag: "Success", value: response });

    const element = <MorningDeskBriefCard environmentId={envId} onSelectAction={vi.fn()} />;

    await act(async () => {
      root.render(element);
      await flushMicrotasks();
    });

    expect(mockState.getLatest).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Reconnected morning desk brief ready");

    // Simulate WebSocket reaching "connected".
    await act(async () => {
      mockState.setPhase("connected");
      await flushMicrotasks();
    });

    expect(mockState.getLatest).toHaveBeenCalledTimes(1);
    expect(mockState.getLatest).toHaveBeenCalledWith({ environmentId: envId, input: {} });
    expect(container.textContent).toContain("Reconnected morning desk brief ready");
  });
});
