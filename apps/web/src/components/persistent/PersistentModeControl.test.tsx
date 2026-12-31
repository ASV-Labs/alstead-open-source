// @vitest-environment jsdom
import {
  EnvironmentId,
  InferenceServerId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  type InferenceServerSnapshot,
  type PersistentSessionDetail,
  type PersistentSessionSummary,
} from "@alstead/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PersistentComposerPanel,
  PersistentModeToggle,
  usePersistentComposerController,
  type PersistentComposerController,
  type PersistentModeRpcClient,
} from "./PersistentModeControl";

const envId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread-persistent-ui-1");
const projectId = ProjectId.make("proj-persistent-1");

const mockLocalServer: InferenceServerSnapshot = {
  id: InferenceServerId.make("srv_local_ollama_1"),
  displayName: "Local Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  enabled: true,
  status: "ready",
  checkedAt: null,
  onThisComputer: true,
  models: [
    { id: "orcarouter/Qwen4-35B-A3B-abliterated:latest" },
    { id: "qwen3.8-27b-uncensored:q4km" },
  ],
};

function makeSessionSummary(
  overrides: Partial<PersistentSessionSummary> = {},
): PersistentSessionSummary {
  const now = IsoDateTime.make(new Date().toISOString());
  const later = IsoDateTime.make(new Date(Date.now() + 2 * 3_600_000).toISOString());
  return {
    id: "ps_ui_test_1",
    threadId,
    projectId,
    title: "WA HVAC-R Research",
    taskKind: "research",
    timeMode: "until_complete",
    executionPolicy: "local_with_web",
    status: "active",
    statusReason: null,
    objective: "Investigate WA commercial HVAC software",
    acceptanceCriteria: ["Verify pricing"],
    steeredConstraints: [],
    config: {
      strategy: "harness",
      harnessId: "local_gateway",
      approvedEndpointUrl: "http://127.0.0.1:11434/v1",
      serverId: InferenceServerId.make("srv_local_ollama_1"),
      model: "orcarouter/Qwen4-35B-A3B-abliterated:latest",
      retrievalProvider: "duckduckgo_html",
      permissions: {
        allowInternetResearch: true,
        allowExternalInference: false,
        approvedInputPaths: [],
        allowWorkspaceRead: false,
        allowWorkspaceWrite: false,
      },
      verification: {
        enableArtifactVerifier: true,
        enableEvidenceVerifier: true,
        enableShellVerifier: false,
        enableRubricVerifier: false,
        requiredDeliverables: [{ relativePath: "REPORT.md" }],
      },
      budget: {
        maxRuntimeMs: 8 * 3_600_000,
        maxIterationDurationMs: 600_000,
        maxIterations: 50,
        maxIterationNoProgressStreak: 3,
        maxObjectiveStagnationStreak: 4,
        deadlineAccounting: "wall_clock",
        pauseOnLowBattery: true,
        lowBatteryPercent: 20,
        thermalProtection: true,
        resumeOnBoot: "auto",
        searchCostCapMicros: 0,
        externalInferenceBudgetMicros: 0,
        maxExternalConsultations: 0,
        maxStoredSourceBytes: 65_536,
        maxPassagesPerSource: 16,
      },
    },
    artifactDir: "/tmp/alstead-ui-test",
    startedAt: now,
    deadlineAt: later,
    pausedAt: null,
    pausedAccumulatedMs: 0,
    currentIteration: 3,
    iterationNoProgressStreak: 0,
    objectiveStagnationStreak: 0,
    escalationStage: 0,
    searchCostMicros: 0,
    externalSpendMicros: 0,
    totalInputTokens: 12000,
    totalOutputTokens: 1500,
    bestVerificationScore: 88,
    lastCheckpointId: "cp_3",
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseEpoch: 1,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makeDetail(summary: PersistentSessionSummary): PersistentSessionDetail {
  return {
    session: summary,
    questions: [],
    tasks: [],
    sources: [],
    findings: [],
    iterations: [],
    verifications: [],
    artifactFiles: [
      {
        relativePath: "REPORT.md",
        bytes: 4096,
        updatedAt: IsoDateTime.make(new Date().toISOString()),
      },
    ],
  };
}

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  if (renderer) {
    act(() => {
      renderer?.unmount();
    });
    renderer = null;
  }
});

function TestComposerHarness(props: {
  readonly rpcClient: PersistentModeRpcClient;
  readonly inferenceServers: ReadonlyArray<InferenceServerSnapshot>;
  readonly gitCwd?: string | null;
  readonly onOpenOvernight?: () => void;
  readonly onController: (controller: PersistentComposerController) => void;
}) {
  const controller = usePersistentComposerController({
    environmentId: envId,
    threadId,
    projectId,
    projectName: props.gitCwd ? "alstead-workshop" : undefined,
    gitCwd: props.gitCwd ?? null,
    rpcClient: props.rpcClient,
    inferenceServers: props.inferenceServers,
  });
  props.onController(controller);
  return (
    <div>
      <PersistentModeToggle
        enabled={controller.enabled}
        isRunning={controller.isRunning}
        currentIteration={controller.activeSession?.currentIteration}
        maxIterations={controller.activeSession?.config.budget.maxIterations}
        onToggle={() => controller.setEnabled((prev) => !prev)}
        environmentId={envId}
        projectId={projectId}
        threadId={threadId}
        gitCwd={props.gitCwd ?? null}
        inferenceServers={props.inferenceServers}
        {...(props.onOpenOvernight ? { onOpenOvernight: props.onOpenOvernight } : {})}
      />
      <PersistentComposerPanel controller={controller} />
    </div>
  );
}

describe("Composer-integrated Persistent Mode controls", () => {
  it("toggles inline inside the composer, uses dropdown-only server/model pickers, binds to active gitCwd, and launches from the main chat prompt", async () => {
    const active = makeSessionSummary();
    const detail = makeDetail(active);
    const rpcClient: PersistentModeRpcClient = {
      listSessions: vi.fn(async () => []),
      getSession: vi.fn(async () => detail),
      createSession: vi.fn(async () => detail),
      pauseSession: vi.fn(async () => active),
      resumeSession: vi.fn(async () => active),
      cancelSession: vi.fn(async () => active),
      steerSession: vi.fn(async () => active),
      extendDeadline: vi.fn(async () => active),
    };

    let latest: PersistentComposerController | null = null;
    await act(async () => {
      renderer = create(
        <RegistryProvider>
          <TestComposerHarness
            rpcClient={rpcClient}
            inferenceServers={[mockLocalServer]}
            gitCwd="/Users/test/my-project"
            onController={(c) => {
              latest = c;
            }}
          />
        </RegistryProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Panel stays hidden until toggled ON, and toggle carries the ALPHA badge
    expect(
      renderer!.root.findAll((n) => n.props["data-persistent-composer-panel"] === "true"),
    ).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain("ALPHA");

    // Toggle Persistent Mode ON from the composer toolbar
    const toggleBtn = renderer!.root.find(
      (n) => n.type === "button" && n.props["data-persistent-mode-toggle"] === "true",
    );
    await act(async () => {
      toggleBtn.props.onClick();
      await Promise.resolve();
    });

    // Strictly dropdown-based server & model selection (no free-text model inputs)
    const selects = renderer!.root.findAllByType("select");
    expect(selects.some((s) => s.props["aria-label"] === "Registered local inference server")).toBe(
      true,
    );
    expect(selects.some((s) => s.props["aria-label"] === "Local executor model")).toBe(true);
    expect(
      renderer!.root
        .findAllByType("input")
        .filter((i) => String(i.props.placeholder ?? "").includes("Local model")),
    ).toHaveLength(0);

    // Working project automatically defaults to Development mode bound to gitCwd
    expect(latest!.taskKind).toBe("development");
    expect(latest!.devRepoPath).toBe("/Users/test/my-project");

    // Launching from main chat box uses registered server, selected model, and isolated worktree
    await act(async () => {
      const ok = await latest!.submitFromComposer("Fix flaky cache invalidation tests");
      expect(ok).toBe(true);
    });
    expect(rpcClient.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        projectId,
        taskKind: "development",
        objective: "Fix flaky cache invalidation tests",
        serverId: "srv_local_ollama_1",
        approvedEndpointUrl: "http://127.0.0.1:11434/v1",
        model: "orcarouter/Qwen4-35B-A3B-abliterated:latest",
        development: expect.objectContaining({
          sourceRepoPath: "/Users/test/my-project",
        }),
      }),
    );
  });

  it("shows live active session controls inline and routes main chat sends to Steer when running", async () => {
    const active = makeSessionSummary();
    const detail = makeDetail(active);
    const rpcClient: PersistentModeRpcClient = {
      listSessions: vi.fn(async () => [active]),
      getSession: vi.fn(async () => detail),
      readArtifact: vi.fn(async ({ relativePath }) => ({
        relativePath,
        bytes: 42,
        content: "# Pentest Report\nVerified finding F-01.",
        truncated: false,
      })),
      createSession: vi.fn(async () => detail),
      pauseSession: vi.fn(async () => ({ ...active, status: "paused_by_user" as const })),
      resumeSession: vi.fn(async () => active),
      cancelSession: vi.fn(async () => ({ ...active, status: "cancelled" as const })),
      steerSession: vi.fn(async () => active),
      extendDeadline: vi.fn(async () => active),
    };

    let latest: PersistentComposerController | null = null;
    await act(async () => {
      renderer = create(
        <RegistryProvider>
          <TestComposerHarness
            rpcClient={rpcClient}
            inferenceServers={[mockLocalServer]}
            onController={(c) => {
              latest = c;
            }}
          />
        </RegistryProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggleText = JSON.stringify(renderer!.toJSON());
    expect(toggleText).toContain("Persistent · 3/50");

    // Inline Pause / +2h / Cancel buttons work
    const buttons = renderer!.root.findAllByType("button");
    const findBtn = (label: string) =>
      buttons.find((b) => b.children.some((c) => typeof c === "string" && c.includes(label)));

    await act(async () => {
      findBtn("Pause")!.props.onClick();
      await Promise.resolve();
    });
    expect(rpcClient.pauseSession).toHaveBeenCalledWith("ps_ui_test_1");

    await act(async () => {
      findBtn("+2h")!.props.onClick();
      await Promise.resolve();
    });
    expect(rpcClient.extendDeadline).toHaveBeenCalledWith({
      sessionId: "ps_ui_test_1",
      extendMs: 2 * 3_600_000,
    });

    // Sending from the main chat box steers the active session instead of starting a new one
    await act(async () => {
      const ok = await latest!.submitFromComposer("Focus on WA fire AHJs");
      expect(ok).toBe(true);
    });
    expect(rpcClient.steerSession).toHaveBeenCalledWith({
      sessionId: "ps_ui_test_1",
      instruction: "Focus on WA fire AHJs",
    });
    expect(rpcClient.createSession).not.toHaveBeenCalled();

    // Clicking the REPORT.md deliverable pill opens the inline artifact viewer
    const reportBtn = renderer!.root
      .findAllByType("button")
      .find((b) => b.findAllByType("span").some((s) => s.children.includes("REPORT.md")));
    expect(reportBtn).toBeDefined();
    await act(async () => {
      reportBtn!.props.onClick();
      await Promise.resolve();
    });
    expect(rpcClient.readArtifact).toHaveBeenCalledWith({
      sessionId: "ps_ui_test_1",
      relativePath: "REPORT.md",
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain("Verified finding F-01.");
  });

  it("exposes Overnight Work launcher beside the toggle and tucks advanced Persistent knobs behind Advanced settings", async () => {
    const active = makeSessionSummary();
    const detail = makeDetail(active);
    const rpcClient: PersistentModeRpcClient = {
      listSessions: vi.fn(async () => []),
      getSession: vi.fn(async () => detail),
      createSession: vi.fn(async () => detail),
      pauseSession: vi.fn(async () => active),
      resumeSession: vi.fn(async () => active),
      cancelSession: vi.fn(async () => active),
      steerSession: vi.fn(async () => active),
      extendDeadline: vi.fn(async () => active),
    };
    const onOpenOvernight = vi.fn();

    await act(async () => {
      renderer = create(
        <RegistryProvider>
          <TestComposerHarness
            rpcClient={rpcClient}
            inferenceServers={[mockLocalServer]}
            gitCwd="/Users/test/my-project"
            onOpenOvernight={onOpenOvernight}
            onController={() => undefined}
          />
        </RegistryProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Overnight Work launcher sits beside the toggle
    const overnightBtn = renderer!.root.find(
      (n) => n.type === "button" && n.props["data-overnight-work-launcher"] === "true",
    );
    expect(
      overnightBtn.findAllByType("span").some((s) => s.children.includes("Overnight Work")),
    ).toBe(true);
    await act(async () => {
      overnightBtn.props.onClick();
    });
    expect(onOpenOvernight).toHaveBeenCalledTimes(1);

    // Toggle Persistent panel ON -> advanced knobs stay tucked behind "Advanced settings"
    const toggleBtn = renderer!.root.find(
      (n) => n.type === "button" && n.props["data-persistent-mode-toggle"] === "true",
    );
    await act(async () => {
      toggleBtn.props.onClick();
      await Promise.resolve();
    });

    expect(
      renderer!.root.findAll((n) => n.props["data-persistent-advanced-panel"] === "true"),
    ).toHaveLength(0);
    expect(
      renderer!.root
        .findAllByType("select")
        .some((s) => s.props["aria-label"] === "Local evaluator model (optional)"),
    ).toBe(false);

    // Expand "Advanced settings" collapsible -> reveals evaluator, policy, time mode, profile, iters, dev inputs
    const advBtn = renderer!.root.find(
      (n) => n.type === "button" && n.props["data-persistent-advanced-toggle"] === "true",
    );
    await act(async () => {
      advBtn.props.onClick();
    });

    expect(
      renderer!.root.findAll((n) => n.props["data-persistent-advanced-panel"] === "true"),
    ).toHaveLength(1);
    expect(
      renderer!.root
        .findAllByType("select")
        .some((s) => s.props["aria-label"] === "Local evaluator model (optional)"),
    ).toBe(true);
    expect(
      renderer!.root
        .findAllByType("select")
        .some((s) => s.props["aria-label"] === "Execution policy"),
    ).toBe(true);
  });
});
