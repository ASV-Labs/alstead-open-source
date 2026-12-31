// @vitest-environment jsdom
import {
  DEFAULT_MORNING_BRIEF_POLICY,
  EnvironmentId,
  ProjectId,
  type MorningBriefAction,
  type MorningBriefSnapshot,
  type MorningBriefStateResponse,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MorningDeskBriefCard,
  formatRunHourLabel,
  mapMorningBriefLaneToEffort,
  type MorningBriefRpcClient,
  type MorningDeskBriefController,
} from "./MorningDeskBriefCard";

const envId = EnvironmentId.make("env-morning-brief-test");
const flagshipProjectId = ProjectId.make("proj-flagship");
const ledgerProjectId = ProjectId.make("proj-ledger");

const sampleActions: readonly MorningBriefAction[] = [
  {
    id: "act-review-auth",
    title: "Review auth diff before merge",
    description: "Inspect 3 uncommitted files on alstead/flagship-v1.3-dreaming.",
    prompt:
      "Review the uncommitted auth changes on alstead/flagship-v1.3-dreaming and verify tests.",
    projectId: flagshipProjectId,
    lane: "code",
  },
  {
    id: "act-triage-board",
    title: "Triage 4 open board cards",
    description: "Prioritize today's high-impact cards in Alstead Flagship.",
    prompt:
      "Review the 4 open board cards in Alstead Flagship and suggest today's execution order.",
    projectId: flagshipProjectId,
    lane: "deep",
  },
  {
    id: "act-sync-ledger",
    title: "Summarize Ledger overnight commits",
    description: "Quick local recap of the last 24h changes.",
    prompt: "Summarize the last 24 hours of commits in Ledger concisely.",
    projectId: ledgerProjectId,
    lane: "quick",
  },
  {
    id: "act-ui-audit",
    title: "Check screenshot regressions",
    description: "Inspect recent UI captures for layout regressions.",
    prompt: "Inspect the latest UI screenshots for regressions.",
    projectId: flagshipProjectId,
    lane: "vision",
  },
  {
    id: "act-overflow-fifth",
    title: "Fifth action should be truncated",
    description: "Only the top 4 actions should render.",
    prompt: "This fifth action should not be shown.",
    lane: "quick",
  },
];

const sampleBrief: MorningBriefSnapshot = {
  briefId: "brief_2026_12_12_01",
  generatedAt: "2026-12-12T08:00:00.000Z",
  dismissedAt: null,
  mode: "local-llm",
  modelUsed: "qwen3.5-9b-quick:q4km",
  engine: "Ollama",
  costUsd: 0,
  headline: "Flagship v1.3 ready for morning review across 2 active repos",
  summary:
    "Overnight local synthesis found 5 commits and 3 uncommitted files in Alstead Flagship plus 1 commit in Ledger. Start by reviewing the auth diff and prioritizing open board cards.",
  projects: [
    {
      projectId: flagshipProjectId,
      projectName: "Alstead Flagship",
      cwd: "/workspace/alstead-flagship",
      branch: "alstead/flagship-v1.3-dreaming",
      commitsLast24h: 5,
      dirtyFileCount: 3,
      recentSubjects: ["feat: morning brief rpc", "test: add contract suite"],
      openBoardCards: 4,
    },
    {
      projectId: ledgerProjectId,
      projectName: "Ledger",
      cwd: "/workspace/ledger",
      branch: "main",
      commitsLast24h: 1,
      dirtyFileCount: 0,
      recentSubjects: ["chore: tidy export"],
      openBoardCards: 2,
    },
  ],
  actions: [...sampleActions],
  durationMs: 1420,
  unloadedAfterRun: true,
};

function makeState(overrides: Partial<MorningBriefStateResponse> = {}): MorningBriefStateResponse {
  return {
    policy: DEFAULT_MORNING_BRIEF_POLICY,
    latest: null,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("MorningDeskBriefCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

  it("renders the compact collapsed bar when no brief exists and generates a brief via RPC on click", async () => {
    const getLatest = vi.fn<MorningBriefRpcClient["getLatest"]>(async () => makeState());
    const generateNow = vi.fn<MorningBriefRpcClient["generateNow"]>(async () =>
      makeState({ latest: sampleBrief }),
    );
    const rpcClient: MorningBriefRpcClient = {
      getLatest,
      generateNow,
      updatePolicy: vi.fn(async () => null),
      dismiss: vi.fn(async () => null),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <MorningDeskBriefCard
            environmentId={envId}
            rpcClient={rpcClient}
            onSelectAction={vi.fn()}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    expect(getLatest).toHaveBeenCalledTimes(1);
    const section = container.querySelector<HTMLElement>('[data-morning-brief-card="true"]');
    expect(section?.dataset.morningBriefState).toBe("collapsed");
    expect(section?.textContent).toContain("Morning Desk Brief");
    expect(section?.textContent).toContain("$0 Local");
    expect(section?.textContent).toContain("Nightly");
    const hourSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Nightly brief hour"]',
    );
    expect(hourSelect).not.toBeNull();
    expect(hourSelect?.value).toBe("3");
    expect(section?.textContent).toContain("Generate Brief");

    const generateButton = container.querySelector<HTMLButtonElement>(
      '[data-morning-brief-generate="true"]',
    );
    expect(generateButton).not.toBeNull();

    await act(async () => {
      generateButton?.click();
      await flushMicrotasks();
    });

    expect(generateNow).toHaveBeenCalledTimes(1);
    expect(generateNow).toHaveBeenCalledWith({ force: true });

    const expanded = container.querySelector<HTMLElement>('[data-morning-brief-card="true"]');
    expect(expanded?.dataset.morningBriefState).toBe("expanded");
    expect(expanded?.textContent).toContain(sampleBrief.headline);
  });

  it("renders collapsed bar when latest brief has already been dismissed", async () => {
    const dismissedBrief: MorningBriefSnapshot = {
      ...sampleBrief,
      dismissedAt: "2026-12-12T08:15:00.000Z",
    };
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: dismissedBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    const section = container.querySelector<HTMLElement>('[data-morning-brief-card="true"]');
    expect(section?.dataset.morningBriefState).toBe("collapsed");
    expect(container.querySelector('[data-morning-brief-headline="true"]')).toBeNull();
  });

  it("renders expanded brief details including $0 Local, model badge, RAM Unloaded, summary, and project pulses", async () => {
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: sampleBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    const section = container.querySelector<HTMLElement>('[data-morning-brief-card="true"]');
    expect(section?.dataset.morningBriefState).toBe("expanded");
    expect(container.querySelector('[data-morning-brief-cost="true"]')?.textContent).toBe(
      "$0 Local",
    );
    expect(container.querySelector('[data-morning-brief-model="true"]')?.textContent).toContain(
      "qwen3.5-9b-quick:q4km",
    );
    expect(container.querySelector('[data-morning-brief-unloaded="true"]')?.textContent).toContain(
      "RAM Unloaded",
    );
    expect(container.querySelector('[data-morning-brief-headline="true"]')?.textContent).toBe(
      sampleBrief.headline,
    );
    expect(container.querySelector('[data-morning-brief-summary="true"]')?.textContent).toBe(
      sampleBrief.summary,
    );

    const flagshipPulse = container.querySelector(
      `[data-morning-brief-project="${flagshipProjectId}"]`,
    );
    expect(flagshipPulse?.textContent).toContain("Alstead Flagship");
    expect(flagshipPulse?.textContent).toContain("alstead/flagship-v1.3-dreaming");
    expect(flagshipPulse?.textContent).toContain("5 commits");
    expect(flagshipPulse?.textContent).toContain("3 modified");
    expect(flagshipPulse?.textContent).toContain("4 board");

    const ledgerPulse = container.querySelector(
      `[data-morning-brief-project="${ledgerProjectId}"]`,
    );
    expect(ledgerPulse?.textContent).toContain("Ledger");
    expect(ledgerPulse?.textContent).toContain("main");
    expect(ledgerPulse?.textContent).toContain("1 commit");
    expect(ledgerPulse?.textContent).toContain("0 modified");
    expect(ledgerPulse?.textContent).toContain("2 board");
  });

  it("renders Offline deterministic badge and omits RAM Unloaded when deterministic fallback ran", async () => {
    const offlineBrief: MorningBriefSnapshot = {
      ...sampleBrief,
      mode: "deterministic-offline",
      modelUsed: null,
      engine: null,
      unloadedAfterRun: false,
    };
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: offlineBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    expect(container.querySelector('[data-morning-brief-model="true"]')?.textContent).toContain(
      "Offline deterministic",
    );
    expect(container.querySelector('[data-morning-brief-unloaded="true"]')).toBeNull();
    expect(container.querySelector('[data-morning-brief-fallback-reason="true"]')).toBeNull();
  });

  it("displays fallbackReason caption when deterministic-offline includes a fallbackReason", async () => {
    const offlineWithReason = {
      ...sampleBrief,
      mode: "deterministic-offline" as const,
      modelUsed: null,
      engine: null,
      unloadedAfterRun: false,
      fallbackReason:
        "No ready loopback Ollama model found; synthesized locally from git & board state.",
    } as MorningBriefSnapshot;
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: offlineWithReason }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    const reasonNode = container.querySelector('[data-morning-brief-fallback-reason="true"]');
    expect(reasonNode).not.toBeNull();
    expect(reasonNode?.textContent).toContain("Offline fallback:");
    expect(reasonNode?.textContent).toContain("No ready loopback Ollama model found");
  });

  it("invokes onSelectAction with exact prompt and lane on click and caps visible actions at 4", async () => {
    const onSelectAction = vi.fn<(action: MorningBriefAction) => void>();
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: sampleBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={onSelectAction} />);
    });

    const actionButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-morning-brief-action]"),
    );
    expect(actionButtons).toHaveLength(4);
    expect(container.querySelector('[data-morning-brief-action="act-overflow-fifth"]')).toBeNull();

    await act(async () => {
      actionButtons[0]?.click();
      actionButtons[1]?.click();
    });

    expect(onSelectAction).toHaveBeenCalledTimes(2);
    expect(onSelectAction).toHaveBeenNthCalledWith(1, sampleActions[0]);
    expect(onSelectAction).toHaveBeenNthCalledWith(2, sampleActions[1]);
  });

  it("toggles opt-in Nightly schedule via updatePolicy({ enabled: true }) and back off", async () => {
    const updatePolicy = vi.fn<MorningBriefRpcClient["updatePolicy"]>(async (patch) =>
      makeState({
        policy: {
          enabled: patch.enabled ?? DEFAULT_MORNING_BRIEF_POLICY.enabled,
          runHourLocal: patch.runHourLocal ?? DEFAULT_MORNING_BRIEF_POLICY.runHourLocal,
          maxProjects: patch.maxProjects ?? DEFAULT_MORNING_BRIEF_POLICY.maxProjects,
          localOnly: patch.localOnly ?? DEFAULT_MORNING_BRIEF_POLICY.localOnly,
          autoUnloadAfterRun:
            patch.autoUnloadAfterRun ?? DEFAULT_MORNING_BRIEF_POLICY.autoUnloadAfterRun,
        },
      }),
    );
    const rpcClient: MorningBriefRpcClient = {
      getLatest: vi.fn(async () => makeState()),
      generateNow: vi.fn(async () => null),
      updatePolicy,
      dismiss: vi.fn(async () => null),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <MorningDeskBriefCard
            environmentId={envId}
            rpcClient={rpcClient}
            onSelectAction={vi.fn()}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    const toggle = container.querySelector<HTMLElement>(
      '[data-morning-brief-nightly-toggle="true"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      toggle?.click();
      await flushMicrotasks();
    });

    expect(updatePolicy).toHaveBeenNthCalledWith(1, { enabled: true });
    expect(
      container
        .querySelector('[data-morning-brief-nightly-toggle="true"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    await act(async () => {
      container.querySelector<HTMLElement>('[data-morning-brief-nightly-toggle="true"]')?.click();
      await flushMicrotasks();
    });

    expect(updatePolicy).toHaveBeenNthCalledWith(2, { enabled: false });
  });

  it("displays saved runHourLocal and updates nightly brief hour via onUpdatePolicy({ runHourLocal })", async () => {
    const updatePolicy = vi.fn<MorningBriefRpcClient["updatePolicy"]>(async (patch) =>
      makeState({
        policy: {
          ...DEFAULT_MORNING_BRIEF_POLICY,
          enabled: patch.enabled ?? true,
          runHourLocal: patch.runHourLocal ?? 6,
        },
      }),
    );
    const rpcClient: MorningBriefRpcClient = {
      getLatest: vi.fn(async () =>
        makeState({
          policy: {
            ...DEFAULT_MORNING_BRIEF_POLICY,
            enabled: true,
            runHourLocal: 7,
          },
        }),
      ),
      generateNow: vi.fn(async () => null),
      updatePolicy,
      dismiss: vi.fn(async () => null),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <MorningDeskBriefCard
            environmentId={envId}
            rpcClient={rpcClient}
            onSelectAction={vi.fn()}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    const hourSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Nightly brief hour"]',
    );
    expect(hourSelect).not.toBeNull();
    expect(hourSelect?.options).toHaveLength(24);
    expect(hourSelect?.options[0]?.textContent).toBe("12 AM");
    expect(hourSelect?.options[7]?.textContent).toBe("7 AM");
    expect(hourSelect?.options[12]?.textContent).toBe("12 PM");
    expect(hourSelect?.options[23]?.textContent).toBe("11 PM");
    expect(hourSelect?.value).toBe("7");

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(hourSelect, "22");
      hourSelect?.dispatchEvent(new Event("change", { bubbles: true }));
      await flushMicrotasks();
    });

    expect(updatePolicy).toHaveBeenCalledWith({ runHourLocal: 22 });
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="Nightly brief hour"]')?.value,
    ).toBe("22");
    expect(
      container
        .querySelector('[data-morning-brief-nightly-toggle="true"]')
        ?.getAttribute("aria-label"),
    ).toBe("Nightly 10 PM dreaming schedule");
  });

  it("allows changing runHourLocal from the expanded brief header", async () => {
    const onUpdatePolicy = vi.fn();
    const controller: MorningDeskBriefController = {
      state: makeState({
        policy: { ...DEFAULT_MORNING_BRIEF_POLICY, enabled: true, runHourLocal: 5 },
        latest: sampleBrief,
      }),
      onGenerate: vi.fn(),
      onUpdatePolicy,
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    const hourSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Nightly brief hour"]',
    );
    expect(hourSelect).not.toBeNull();
    expect(hourSelect?.value).toBe("5");

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(hourSelect, "6");
      hourSelect?.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onUpdatePolicy).toHaveBeenCalledWith({ runHourLocal: 6 });
  });

  it("calls dismiss({ briefId }) and collapses to the compact bar", async () => {
    const dismiss = vi.fn<MorningBriefRpcClient["dismiss"]>(async ({ briefId }) =>
      makeState({
        latest: {
          ...sampleBrief,
          briefId: briefId ?? sampleBrief.briefId,
          dismissedAt: "2026-12-12T08:30:00.000Z",
        },
      }),
    );
    const rpcClient: MorningBriefRpcClient = {
      getLatest: vi.fn(async () => makeState({ latest: sampleBrief })),
      generateNow: vi.fn(async () => null),
      updatePolicy: vi.fn(async () => null),
      dismiss,
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <MorningDeskBriefCard
            environmentId={envId}
            rpcClient={rpcClient}
            onSelectAction={vi.fn()}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    expect(
      container.querySelector<HTMLElement>('[data-morning-brief-card="true"]')?.dataset
        .morningBriefState,
    ).toBe("expanded");

    const dismissButton = container.querySelector<HTMLButtonElement>(
      '[data-morning-brief-dismiss="true"]',
    );
    expect(dismissButton).not.toBeNull();

    await act(async () => {
      dismissButton?.click();
      await flushMicrotasks();
    });

    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledWith({ briefId: sampleBrief.briefId });
    expect(
      container.querySelector<HTMLElement>('[data-morning-brief-card="true"]')?.dataset
        .morningBriefState,
    ).toBe("collapsed");
  });

  it("calls generateNow({ force: true }) when clicking Refresh on an expanded brief", async () => {
    const onGenerate = vi.fn();
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: sampleBrief }),
      onGenerate,
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    const refreshButton = container.querySelector<HTMLButtonElement>(
      '[data-morning-brief-refresh="true"]',
    );
    expect(refreshButton).not.toBeNull();

    await act(async () => {
      refreshButton?.click();
    });

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(onGenerate).toHaveBeenCalledWith(true);
  });

  it("reverts optimistic policy toggle and shows status feedback when updatePolicy RPC fails", async () => {
    const rpcClient: MorningBriefRpcClient = {
      getLatest: vi.fn(async () => makeState()),
      generateNow: vi.fn(async () => null),
      updatePolicy: vi.fn(async () => null),
      dismiss: vi.fn(async () => null),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <MorningDeskBriefCard
            environmentId={envId}
            rpcClient={rpcClient}
            onSelectAction={vi.fn()}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      container.querySelector<HTMLElement>('[data-morning-brief-nightly-toggle="true"]')?.click();
      await flushMicrotasks();
    });

    expect(
      container
        .querySelector('[data-morning-brief-nightly-toggle="true"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(container.querySelector('[data-morning-brief-error="true"]')?.textContent).toContain(
      "Unable to update nightly schedule",
    );
  });

  it("respects visible={false} and disabled={true}", async () => {
    const onSelectAction = vi.fn();
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: sampleBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(
        <MorningDeskBriefCard
          visible={false}
          controller={controller}
          onSelectAction={onSelectAction}
        />,
      );
    });
    expect(container.innerHTML).toBe("");

    await act(async () => {
      root.render(
        <MorningDeskBriefCard
          visible
          disabled
          controller={controller}
          onSelectAction={onSelectAction}
        />,
      );
    });

    const firstAction = container.querySelector<HTMLButtonElement>("[data-morning-brief-action]");
    expect(firstAction?.disabled).toBe(true);
    await act(async () => {
      firstAction?.click();
    });
    expect(onSelectAction).not.toHaveBeenCalled();
  });

  it("maps brief action lanes to effort presets and formats local run hours", () => {
    expect(mapMorningBriefLaneToEffort("quick")).toBe("QUICK");
    expect(mapMorningBriefLaneToEffort("code")).toBe("THINK");
    expect(mapMorningBriefLaneToEffort("deep")).toBe("DEEP");
    expect(mapMorningBriefLaneToEffort("vision")).toBe("THINK");

    expect(formatRunHourLabel(0)).toBe("12 AM");
    expect(formatRunHourLabel(3)).toBe("3 AM");
    expect(formatRunHourLabel(12)).toBe("12 PM");
    expect(formatRunHourLabel(19)).toBe("7 PM");
  });

  it("switches between Personal and Teamwork tabs and renders solo L0 empty state when no teamwork data exists", async () => {
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: sampleBrief }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    expect(container.querySelector('[data-morning-brief-teamwork-badge="true"]')).toBeNull();
    expect(container.querySelector('[data-morning-brief-summary="true"]')).not.toBeNull();

    const teamworkTab = container.querySelector<HTMLButtonElement>(
      '[data-morning-brief-tab="teamwork"]',
    );
    expect(teamworkTab).not.toBeNull();
    await act(async () => {
      teamworkTab?.click();
    });

    expect(container.querySelector('[data-morning-brief-summary="true"]')).toBeNull();
    const emptyState = container.querySelector('[data-morning-brief-teamwork-empty="true"]');
    expect(emptyState).not.toBeNull();
    expect(emptyState?.textContent).toContain("L0 Off");

    const personalTab = container.querySelector<HTMLButtonElement>(
      '[data-morning-brief-tab="personal"]',
    );
    await act(async () => {
      personalTab?.click();
    });
    expect(container.querySelector('[data-morning-brief-summary="true"]')).not.toBeNull();
  });

  it("shows Teamwork count badge and renders deflected questions, guest worktrees, escalations, and attributed commits", async () => {
    const briefWithTeamwork: MorningBriefSnapshot = {
      ...sampleBrief,
      teamwork: {
        questionsDeflectedLast24h: 7,
        pendingEscalationsCount: 1,
        activeGuestWorktreesCount: 2,
        summary: "Your local concierge deflected 7 teammate questions overnight.",
        activeGuestWorktrees: [
          {
            sessionId: "sess_alice_1",
            projectName: "Alstead Flagship",
            ownerHandle: "@alice",
            agentDisplayName: "Alice's Agent",
            accessTier: "L3",
            branchName: "cowork/alice/fix-auth",
            status: "active",
          },
        ],
        pendingEscalations: [
          {
            escalationId: "esc_01",
            projectName: "Alstead Flagship",
            callerHandle: "@bob",
            question: "Should guest tokens expire after 12h or 24h?",
            createdAt: "2026-12-13T07:45:00.000Z",
          },
        ],
        attributedCommits: [
          {
            projectName: "Alstead Flagship",
            commitSha: "abcdef1234567890",
            subject: "feat: harden guest lease checks",
            agents: ["claude-sonnet-4-6"],
            operatorHandle: "@charles",
            delegatedByHandle: "@alice",
          },
        ],
      },
    };
    const controller: MorningDeskBriefController = {
      state: makeState({ latest: briefWithTeamwork }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };

    await act(async () => {
      root.render(<MorningDeskBriefCard controller={controller} onSelectAction={vi.fn()} />);
    });

    // Badge shows pendingEscalationsCount (1) + activeGuestWorktreesCount (2) = 3
    expect(container.querySelector('[data-morning-brief-teamwork-badge="true"]')?.textContent).toBe(
      "3",
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-morning-brief-tab="teamwork"]')?.click();
    });

    expect(
      container.querySelector('[data-morning-brief-teamwork-deflected="true"]')?.textContent,
    ).toContain("7");
    const guestItem = container.querySelector('[data-morning-brief-guest="sess_alice_1"]');
    expect(guestItem?.textContent).toContain("@alice");
    expect(guestItem?.textContent).toContain("cowork/alice/fix-auth");
    expect(guestItem?.textContent).toContain("L3");
    expect(guestItem?.textContent).toContain("active");

    const escalationItem = container.querySelector('[data-morning-brief-escalation="esc_01"]');
    expect(escalationItem?.textContent).toContain("@bob");
    expect(escalationItem?.textContent).toContain("Should guest tokens expire after 12h or 24h?");

    const commitItem = container.querySelector('[data-morning-brief-commit="abcdef1234567890"]');
    expect(commitItem?.textContent).toContain("abcdef1");
    expect(commitItem?.textContent).toContain("Alstead-Agent: claude-sonnet-4-6");
    expect(commitItem?.textContent).toContain("Alstead-Operator: @charles");
    expect(commitItem?.textContent).toContain("Delegated: @alice");
  });

  it("renders Overnight Runs digest section with status badges, verdict pills, deliverables, and 1-click actions", async () => {
    const briefWithOvernight: MorningBriefSnapshot = {
      ...sampleBrief,
      overnightRuns: [
        {
          sessionId: "ps_overnight_pass",
          title: "Overnight Cleanup: trim unused helpers",
          status: "completed",
          branchName: "overnight/cleanup-1",
          commitsCount: 3,
          verificationPassed: true,
          verificationSummary: "Verification passed (96/100)",
          artifactPaths: ["REPORT.md", "CHANGES.diff"],
          openQuestions: [],
        },
        {
          sessionId: "ps_overnight_paused",
          title: "Overnight Bug Hunt: cache race",
          status: "paused_stalled",
          branchName: "overnight/bughunt-2",
          commitsCount: 1,
          verificationPassed: false,
          verificationSummary: "Verification failed: 1 test failure",
          artifactPaths: ["EXECUTION_SUMMARY.md"],
          openQuestions: ["Should stale cache entries evict synchronously?"],
        },
      ],
    };

    const controller: MorningDeskBriefController = {
      state: makeState({ latest: briefWithOvernight }),
      onGenerate: vi.fn(),
      onUpdatePolicy: vi.fn(),
      onDismiss: vi.fn(),
    };
    const onSelectAction = vi.fn();
    const onOpenOvernightThread = vi.fn();
    const onReviewOvernightDiff = vi.fn();
    const onResumeOvernightRun = vi.fn();
    const onOpenOvernightArtifact = vi.fn();

    await act(async () => {
      root.render(
        <MorningDeskBriefCard
          controller={controller}
          onSelectAction={onSelectAction}
          onOpenOvernightThread={onOpenOvernightThread}
          onReviewOvernightDiff={onReviewOvernightDiff}
          onResumeOvernightRun={onResumeOvernightRun}
          onOpenOvernightArtifact={onOpenOvernightArtifact}
        />,
      );
    });

    const section = container.querySelector('[data-morning-brief-overnight-runs="true"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("Overnight Runs");

    const passRun = container.querySelector(
      '[data-morning-brief-overnight-run="ps_overnight_pass"]',
    );
    expect(passRun?.textContent).toContain("Overnight Cleanup: trim unused helpers");
    expect(passRun?.textContent).toContain("overnight/cleanup-1");
    expect(passRun?.textContent).toContain("3 commits");
    expect(
      passRun?.querySelector('[data-morning-brief-overnight-status="completed"]')?.textContent,
    ).toBe("completed");
    expect(
      passRun?.querySelector('[data-morning-brief-overnight-verdict="passed"]')?.textContent,
    ).toContain("Tests passed");
    // Completed runs don't render Resume button
    expect(
      passRun?.querySelector('[data-morning-brief-overnight-resume="ps_overnight_pass"]'),
    ).toBeNull();

    const pausedRun = container.querySelector(
      '[data-morning-brief-overnight-run="ps_overnight_paused"]',
    );
    expect(
      pausedRun?.querySelector('[data-morning-brief-overnight-status="paused_stalled"]')
        ?.textContent,
    ).toBe("paused stalled");
    expect(
      pausedRun?.querySelector('[data-morning-brief-overnight-verdict="failed"]')?.textContent,
    ).toContain("Verification failed");
    expect(pausedRun?.textContent).toContain("Should stale cache entries evict synchronously?");

    // Deliverable click
    await act(async () => {
      passRun
        ?.querySelector<HTMLButtonElement>('[data-morning-brief-overnight-artifact="REPORT.md"]')
        ?.click();
    });
    expect(onOpenOvernightArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ps_overnight_pass" }),
      "REPORT.md",
    );

    // 1-click Open thread / Review diff / Resume
    await act(async () => {
      passRun
        ?.querySelector<HTMLButtonElement>(
          '[data-morning-brief-overnight-open-thread="ps_overnight_pass"]',
        )
        ?.click();
      passRun
        ?.querySelector<HTMLButtonElement>(
          '[data-morning-brief-overnight-review-diff="ps_overnight_pass"]',
        )
        ?.click();
      pausedRun
        ?.querySelector<HTMLButtonElement>(
          '[data-morning-brief-overnight-resume="ps_overnight_paused"]',
        )
        ?.click();
    });

    expect(onOpenOvernightThread).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ps_overnight_pass" }),
    );
    expect(onReviewOvernightDiff).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ps_overnight_pass" }),
    );
    expect(onResumeOvernightRun).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "ps_overnight_paused" }),
    );
  });
});
