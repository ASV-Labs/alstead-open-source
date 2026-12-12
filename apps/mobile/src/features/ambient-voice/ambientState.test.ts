import { describe, expect, it, vi } from "vite-plus/test";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import {
  buildAmbientSyncPayload,
  extractLatestAssistantReplyText,
  handleIncomingWatchVoicePrompt,
  isWatchedRunFinished,
  parseIncomingWatchVoicePrompt,
  resolveAmbientDispatchTarget,
  resolveWatchPromptTarget,
  snapshotAssistantBaseline,
  summarizeReplyForWatch,
  WATCH_TARGET_OFFLINE_CODE,
  WATCH_TARGET_OFFLINE_DETAIL,
  WATCH_THREAD_UNAVAILABLE_DETAIL,
} from "./ambientState";

const ENV_1 = "env_macbook" as EnvironmentId;
const PROJ_A = "proj_alstead" as ProjectId;
const PROJ_B = "proj_booth" as ProjectId;

function makeProject(id: ProjectId, title: string): EnvironmentProject {
  return {
    environmentId: ENV_1,
    id,
    title,
    cwd: `/tmp/${title.toLowerCase()}`,
    scripts: [],
  } as unknown as EnvironmentProject;
}

function makeThread(
  id: string,
  projectId: ProjectId,
  title: string,
  updatedAt: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    environmentId: ENV_1,
    id: id as ThreadId,
    projectId,
    title,
    updatedAt,
    archivedAt: null,
    deletedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestRun: null,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

describe("ambientState widget & watch sync", () => {
  it("picks the most recent active thread per project and prioritizes needs-you / working", () => {
    const payload = buildAmbientSyncPayload({
      now: 1_700_000_000_000,
      environments: [
        {
          environmentId: ENV_1,
          environmentLabel: "Dev MacBook",
          displayUrl: "http://192.168.1.5:3000",
          isRelayManaged: false,
          isEnabled: true,
          connectionState: "connected",
          connectionError: null,
          connectionErrorTraceId: null,
        },
      ],
      projects: [makeProject(PROJ_A, "Alstead"), makeProject(PROJ_B, "Booth")],
      threads: [
        makeThread("t_old", PROJ_A, "Old thread", "2026-12-09T10:00:00.000Z"),
        makeThread("t_new", PROJ_A, "Foldable widget", "2026-12-10T11:00:00.000Z", {
          latestRun: { status: "running" } as EnvironmentThreadShell["latestRun"],
        }),
        makeThread("t_booth", PROJ_B, "Deploy check", "2026-12-10T10:00:00.000Z", {
          hasPendingApprovals: true,
        }),
      ],
    });

    expect(payload.projects).toHaveLength(2);
    // Booth is waiting ("Needs you"), so it sorts ahead of Working.
    expect(payload.projects[0]).toMatchObject({
      projectTitle: "Booth",
      activeThreadId: "t_booth",
      statusWord: "Needs you",
      statusTone: "waiting",
      computerLabel: "Dev MacBook",
    });
    expect(payload.projects[1]).toMatchObject({
      projectTitle: "Alstead",
      activeThreadId: "t_new",
      statusWord: "Working",
      statusTone: "working",
    });
  });

  it("parses incoming watch prompts and rejects empty transcripts", () => {
    expect(parseIncomingWatchVoicePrompt('{"transcript":"   "}')).toBeNull();
    expect(
      parseIncomingWatchVoicePrompt(
        JSON.stringify({
          clientMessageId: "w_123",
          environmentId: "env_1",
          projectId: "proj_1",
          transcript: "Run the Android tests",
        }),
      ),
    ).toEqual({
      clientMessageId: "w_123",
      environmentId: "env_1",
      projectId: "proj_1",
      threadId: null,
      transcript: "Run the Android tests",
    });
  });

  it("trims long assistant replies and strips markdown for watch chat and TTS", () => {
    const long = "A".repeat(300);
    const summary = summarizeReplyForWatch(long, 60);
    expect(summary.length).toBeLessThanOrEqual(60);
    expect(summary.endsWith("…")).toBe(true);

    const md =
      "## Done!\nI fixed **the build** in `MainActivity.kt` — see [walkthrough](file:///tmp/w.md).\n```ts\nconst x = 1;\n```";
    expect(summarizeReplyForWatch(md)).toBe(
      "Done! I fixed the build in MainActivity.kt — see walkthrough. [code updated]",
    );
  });

  it("extracts the most recent non-empty assistant reply from thread messages", () => {
    expect(extractLatestAssistantReplyText(null)).toBeNull();
    expect(
      extractLatestAssistantReplyText([
        { role: "user", text: "Run tests" },
        { role: "assistant", text: "First reply" },
        { role: "user", text: "And build?" },
        { role: "assistant", text: "All 42 tests passed and APK is built." },
        { role: "assistant", text: "   " },
      ]),
    ).toBe("All 42 tests passed and APK is built.");
  });

  it("never leaks a stale previous-turn assistant reply while projection is catching up", () => {
    const staleMessages = [
      { id: "u_1", role: "user", text: "Old question", streaming: false, runId: "run_1" },
      { id: "a_1", role: "assistant", text: "Old answer", streaming: false, runId: "run_1" },
    ];

    // Dispatched u_2, but projection still only has u_1/a_1 -> must return null so grace wait runs.
    expect(
      extractLatestAssistantReplyText(staleMessages, {
        afterUserMessageId: "u_2",
        targetRunId: "run_2",
        initialRunId: "run_1",
        previousAssistantMessageId: "a_1",
        previousAssistantCount: 1,
        allowStreaming: false,
      }),
    ).toBeNull();

    // User message u_2 arrived, but assistant reply a_2 hasn't landed yet -> still null.
    const withUserOnly = [
      ...staleMessages,
      { id: "u_2", role: "user", text: "New question", streaming: false, runId: "run_2" },
    ];
    expect(
      extractLatestAssistantReplyText(withUserOnly, {
        afterUserMessageId: "u_2",
        targetRunId: "run_2",
        initialRunId: "run_1",
        allowStreaming: false,
      }),
    ).toBeNull();

    // Streaming partial reply a_2 arrives: wait when allowStreaming=false, allow when allowStreaming=true.
    const withStreaming = [
      ...withUserOnly,
      { id: "a_2", role: "assistant", text: "Partial...", streaming: true, runId: "run_2" },
    ];
    expect(
      extractLatestAssistantReplyText(withStreaming, {
        assistantMessageId: "a_2",
        afterUserMessageId: "u_2",
        allowStreaming: false,
      }),
    ).toBeNull();
    expect(
      extractLatestAssistantReplyText(withStreaming, {
        assistantMessageId: "a_2",
        afterUserMessageId: "u_2",
        allowStreaming: true,
      }),
    ).toBe("Partial...");

    // Finalized a_2 arrives -> immediately extracted.
    const withFinal = [
      ...withUserOnly,
      {
        id: "a_2",
        role: "assistant",
        text: "All tests pass now.",
        streaming: false,
        runId: "run_2",
      },
    ];
    expect(
      extractLatestAssistantReplyText(withFinal, {
        assistantMessageId: "a_2",
        afterUserMessageId: "u_2",
        allowStreaming: false,
      }),
    ).toBe("All tests pass now.");
  });

  it("guards against stale previous replies using baseline assistant count and ID", () => {
    const initialMessages = [
      { id: "u_1", role: "user", text: "Hi" },
      { id: "a_1", role: "assistant", text: "Previous answer" },
    ];
    const baseline = snapshotAssistantBaseline(initialMessages);
    expect(baseline).toEqual({ lastAssistantMessageId: "a_1", assistantCount: 1 });

    expect(
      extractLatestAssistantReplyText(initialMessages, {
        previousAssistantMessageId: baseline.lastAssistantMessageId,
        previousAssistantCount: baseline.assistantCount,
      }),
    ).toBeNull();

    expect(
      extractLatestAssistantReplyText(
        [...initialMessages, { id: "a_2", role: "assistant", text: "Brand new answer" }],
        {
          previousAssistantMessageId: baseline.lastAssistantMessageId,
          previousAssistantCount: baseline.assistantCount,
        },
      ),
    ).toBe("Brand new answer");
  });

  it("ignores already-completed pre-dispatch runs until a new run finishes or needs user", () => {
    const baseline = {
      initialUpdatedAt: "2026-12-10T10:00:00.000Z",
      initialRunId: "run_1",
      initialRunWasActive: false,
      initialNeedsUser: false,
    };

    // Shell updatedAt bumped when user message persisted, but latestRun is still old completed run_1.
    expect(
      isWatchedRunFinished(
        makeThread("t_1", PROJ_A, "Work", "2026-12-10T10:00:01.000Z", {
          latestRun: { runId: "run_1", status: "completed" } as EnvironmentThreadShell["latestRun"],
        }),
        baseline,
      ),
    ).toBe(false);

    // New run_2 starts running -> still not finished.
    expect(
      isWatchedRunFinished(
        makeThread("t_1", PROJ_A, "Work", "2026-12-10T10:00:02.000Z", {
          latestRun: { runId: "run_2", status: "running" } as EnvironmentThreadShell["latestRun"],
        }),
        baseline,
      ),
    ).toBe(false);

    // New run_2 completes -> finished!
    expect(
      isWatchedRunFinished(
        makeThread("t_1", PROJ_A, "Work", "2026-12-10T10:00:05.000Z", {
          latestRun: { runId: "run_2", status: "completed" } as EnvironmentThreadShell["latestRun"],
        }),
        baseline,
      ),
    ).toBe(true);

    // Steering an already-active run into completion -> finished!
    expect(
      isWatchedRunFinished(
        makeThread("t_1", PROJ_A, "Work", "2026-12-10T10:00:06.000Z", {
          latestRun: { runId: "run_1", status: "completed" } as EnvironmentThreadShell["latestRun"],
        }),
        { ...baseline, initialRunWasActive: true },
      ),
    ).toBe(true);
  });

  it("BUG-003: fails closed when watch Approve targets a missing/offline computer instead of falling back to projects[0]", async () => {
    const ENV_OFFLINE = "env_workstation" as EnvironmentId;
    const PROJ_PROD = "proj_prod_deploy" as ProjectId;

    const onlineEnv = {
      environmentId: ENV_1,
      environmentLabel: "Dev MacBook",
      displayUrl: "http://192.168.1.5:3000",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "connected" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };

    const payload = buildAmbientSyncPayload({
      now: 1_700_000_000_000,
      environments: [onlineEnv],
      projects: [makeProject(PROJ_A, "Alstead")],
      threads: [makeThread("t_alstead", PROJ_A, "Local refactor", "2026-12-10T11:00:00.000Z")],
    });

    const dispatchPrompt = vi.fn();
    const sendAck = vi.fn();

    const outcome = await handleIncomingWatchVoicePrompt({
      rawJson: JSON.stringify({
        clientMessageId: "w_approve_offline",
        environmentId: ENV_OFFLINE,
        projectId: PROJ_PROD,
        threadId: "t_deploy",
        transcript: "Looks good — please proceed.",
      }),
      projects: payload.projects,
      environments: [onlineEnv],
      dispatchPrompt,
      sendAck,
    });

    expect(outcome.handled).toBe(true);
    expect(outcome.dispatched).toBe(false);
    expect(dispatchPrompt).not.toHaveBeenCalled();
    expect(sendAck).toHaveBeenCalledTimes(1);
    expect(sendAck).toHaveBeenCalledWith({
      clientMessageId: "w_approve_offline",
      status: "error",
      code: WATCH_TARGET_OFFLINE_CODE,
      projectTitle: "Alstead",
      threadTitle: "",
      detail: WATCH_TARGET_OFFLINE_DETAIL,
    });
  });

  it("BUG-003: fails closed when targeted project is still cached but its computer is disconnected", async () => {
    const ENV_OFFLINE = "env_workstation" as EnvironmentId;
    const PROJ_PROD = "proj_prod_deploy" as ProjectId;

    const onlineEnv = {
      environmentId: ENV_1,
      environmentLabel: "MacBook",
      displayUrl: "http://192.168.1.5:3000",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "connected" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };
    const offlineEnv = {
      environmentId: ENV_OFFLINE,
      environmentLabel: "Linux Workstation",
      displayUrl: "http://192.168.1.9:3000",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "offline" as const,
      connectionError: "Socket closed",
      connectionErrorTraceId: null,
    };

    const cachedOfflineProject = {
      environmentId: ENV_OFFLINE,
      id: PROJ_PROD,
      title: "ProdDeploy",
      cwd: "/srv/prod",
      scripts: [],
    } as unknown as EnvironmentProject;

    const payload = buildAmbientSyncPayload({
      now: 1_700_000_000_000,
      environments: [onlineEnv, offlineEnv],
      projects: [makeProject(PROJ_A, "Alstead"), cachedOfflineProject],
      threads: [makeThread("t_alstead", PROJ_A, "Local work", "2026-12-10T11:00:00.000Z")],
    });

    const dispatchPrompt = vi.fn();
    const sendAck = vi.fn();

    const outcome = await handleIncomingWatchVoicePrompt({
      rawJson: JSON.stringify({
        clientMessageId: "w_approve_cached_offline",
        environmentId: ENV_OFFLINE,
        projectId: PROJ_PROD,
        transcript: "Looks good — please proceed.",
      }),
      projects: payload.projects,
      environments: [onlineEnv, offlineEnv],
      dispatchPrompt,
      sendAck,
    });

    expect(outcome.dispatched).toBe(false);
    expect(dispatchPrompt).not.toHaveBeenCalled();
    expect(sendAck).toHaveBeenCalledWith({
      clientMessageId: "w_approve_cached_offline",
      status: "error",
      code: "TARGET_OFFLINE",
      projectTitle: "ProdDeploy",
      threadTitle: "",
      detail: "Selected computer is offline — nothing was sent.",
    });
  });

  it("BUG-003: fails closed on partial target IDs and dispatches only when exact target is connected", async () => {
    const onlineEnv = {
      environmentId: ENV_1,
      environmentLabel: "MacBook",
      displayUrl: "http://192.168.1.5:3000",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "connected" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };
    const payload = buildAmbientSyncPayload({
      now: 1_700_000_000_000,
      environments: [onlineEnv],
      projects: [makeProject(PROJ_A, "Alstead"), makeProject(PROJ_B, "Booth")],
      threads: [
        makeThread("t_alstead", PROJ_A, "Main", "2026-12-10T11:00:00.000Z"),
        makeThread("t_booth", PROJ_B, "Deploy", "2026-12-10T12:00:00.000Z"),
      ],
    });

    // Partial target (environmentId without projectId) must fail closed.
    const partial = resolveWatchPromptTarget({
      prompt: {
        clientMessageId: "w_partial",
        environmentId: ENV_1,
        projectId: null,
        threadId: null,
        transcript: "Approve",
      },
      projects: payload.projects,
      environments: [onlineEnv],
    });
    expect(partial).toEqual({
      ok: false,
      code: "TARGET_OFFLINE",
      projectTitle: "Alstead",
      detail: WATCH_TARGET_OFFLINE_DETAIL,
    });

    // Exact connected target dispatches to Booth (NOT Alstead).
    const dispatchPrompt = vi.fn().mockResolvedValue({
      ok: true,
      environmentId: ENV_1,
      threadId: "t_booth" as ThreadId,
      threadTitle: "Deploy",
    });
    const sendAck = vi.fn();
    const outcome = await handleIncomingWatchVoicePrompt({
      rawJson: JSON.stringify({
        clientMessageId: "w_exact_ok",
        environmentId: ENV_1,
        projectId: PROJ_B,
        threadId: "t_booth",
        transcript: "Looks good — please proceed.",
      }),
      projects: payload.projects,
      environments: [onlineEnv],
      dispatchPrompt,
      sendAck,
    });

    expect(outcome.dispatched).toBe(true);
    expect(dispatchPrompt).toHaveBeenCalledTimes(1);
    expect(dispatchPrompt).toHaveBeenCalledWith({
      environmentId: ENV_1,
      projectId: PROJ_B,
      threadId: "t_booth",
      text: "Looks good — please proceed.",
    });
    expect(sendAck).toHaveBeenCalledWith({
      clientMessageId: "w_exact_ok",
      status: "sent",
      projectTitle: "Booth",
      threadTitle: "Deploy",
    });
  });

  it("BUG-003: resolveAmbientDispatchTarget fails closed when computer is offline or explicit threadId is missing", () => {
    const onlineEnv = {
      environmentId: ENV_1,
      environmentLabel: "MacBook",
      displayUrl: "http://192.168.1.5:3000",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "connected" as const,
      connectionError: null,
      connectionErrorTraceId: null,
    };
    const offlineEnv = { ...onlineEnv, connectionState: "offline" as const };
    const projectA = makeProject(PROJ_A, "Alstead");
    const activeThread = makeThread(
      "t_other",
      PROJ_A,
      "Unrelated thread",
      "2026-12-10T11:00:00.000Z",
    );

    // Computer offline -> fail closed even though project is cached.
    expect(
      resolveAmbientDispatchTarget({
        environmentId: ENV_1,
        projectId: PROJ_A,
        threadId: "t_other" as ThreadId,
        projects: [projectA],
        threads: [activeThread],
        environments: [offlineEnv],
      }),
    ).toEqual({
      ok: false,
      code: "TARGET_OFFLINE",
      threadTitle: "Alstead",
      error: WATCH_TARGET_OFFLINE_DETAIL,
    });

    // Explicit threadId missing/archived -> fail closed, NEVER fall back to `t_other`!
    expect(
      resolveAmbientDispatchTarget({
        environmentId: ENV_1,
        projectId: PROJ_A,
        threadId: "t_archived_approval" as ThreadId,
        projects: [projectA],
        threads: [activeThread],
        environments: [onlineEnv],
      }),
    ).toEqual({
      ok: false,
      code: "TARGET_OFFLINE",
      threadTitle: "Alstead",
      error: WATCH_THREAD_UNAVAILABLE_DETAIL,
    });

    // Unspecified threadId on connected computer -> routes to latest active thread.
    const okResult = resolveAmbientDispatchTarget({
      environmentId: ENV_1,
      projectId: PROJ_A,
      threadId: null,
      projects: [projectA],
      threads: [activeThread],
      environments: [onlineEnv],
    });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.targetThread?.id).toBe("t_other");
    }
  });
});
