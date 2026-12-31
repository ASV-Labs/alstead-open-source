/**
 * Composer-integrated Persistent Mode toggle, inline parameter bar, and live session strip.
 *
 * Lives directly inside `ChatComposer`:
 * - `PersistentModeToggle` sits in the main composer toolbar (beside the model & reasoning pickers)
 * - `PersistentComposerPanel` renders inline inside the composer card whenever Persistent Mode is
 *   toggled ON or a persistent session is active/paused on the current thread
 * - Server and model selection are strictly dropdown-backed from registered local inference servers
 *   (no raw plain-text model input that invites typos)
 * - Submitting from the main chat box launches Persistent Mode bound to the active project/thread,
 *   or steers the active persistent session if one is already running.
 */
import {
  InferenceServerId,
  PERSISTENT_WS_METHODS,
  type EnvironmentId,
  type InferenceServerSnapshot,
  type OvernightLaunchInput,
  type PersistentCreateSessionInput,
  type PersistentExecutionPolicy,
  type PersistentExtendDeadlineInput,
  type PersistentListSessionsInput,
  type PersistentOperatingProfile,
  type PersistentReadArtifactInput,
  type PersistentReadArtifactResult,
  type PersistentSessionDetail,
  type PersistentSessionRecord,
  type PersistentSessionSummary,
  type PersistentSteerSessionInput,
  type PersistentTaskKind,
  type ProjectId,
  type ThreadId,
} from "@alstead/contracts";
import { createEnvironmentRpcCommand } from "@alstead/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  MoonStarIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  RepeatIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { OvernightWorkDialog } from "./OvernightWorkDialog";

const listSessionsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:list-sessions",
  tag: PERSISTENT_WS_METHODS.persistentListSessions,
});
const getSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:get-session",
  tag: PERSISTENT_WS_METHODS.persistentGetSession,
});
const readArtifactCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:read-artifact",
  tag: PERSISTENT_WS_METHODS.persistentReadArtifact,
});
const createSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:create-session",
  tag: PERSISTENT_WS_METHODS.persistentCreateSession,
});
const pauseSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:pause-session",
  tag: PERSISTENT_WS_METHODS.persistentPauseSession,
});
const resumeSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:resume-session",
  tag: PERSISTENT_WS_METHODS.persistentResumeSession,
});
const cancelSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:cancel-session",
  tag: PERSISTENT_WS_METHODS.persistentCancelSession,
});
const steerSessionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:steer-session",
  tag: PERSISTENT_WS_METHODS.persistentSteerSession,
});
const extendDeadlineCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "persistent:extend-deadline",
  tag: PERSISTENT_WS_METHODS.persistentExtendDeadline,
});

const NO_INFERENCE_SERVERS: ReadonlyArray<InferenceServerSnapshot> = [];

function formatRpcError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  const match = /PersistentModeError:\s*([^\])]+)/.exec(raw);
  if (match?.[1]) return match[1].trim();
  return raw;
}

export interface PersistentModeRpcClient {
  readonly listSessions: (
    input: PersistentListSessionsInput,
  ) => Promise<ReadonlyArray<PersistentSessionSummary>>;
  readonly getSession: (sessionId: string) => Promise<PersistentSessionDetail>;
  readonly readArtifact?: (
    input: PersistentReadArtifactInput,
  ) => Promise<PersistentReadArtifactResult>;
  readonly createSession: (input: PersistentCreateSessionInput) => Promise<PersistentSessionDetail>;
  readonly pauseSession: (sessionId: string) => Promise<PersistentSessionSummary>;
  readonly resumeSession: (sessionId: string) => Promise<PersistentSessionSummary>;
  readonly cancelSession: (sessionId: string) => Promise<PersistentSessionSummary>;
  readonly steerSession: (input: PersistentSteerSessionInput) => Promise<PersistentSessionSummary>;
  readonly extendDeadline: (
    input: PersistentExtendDeadlineInput,
  ) => Promise<PersistentSessionSummary>;
}

function isRunningStatus(status: PersistentSessionSummary["status"]): boolean {
  return status === "active" || status === "verifying" || status === "wrapping_up";
}

function formatRemaining(deadlineIso: string): string {
  const diffMs = Date.parse(deadlineIso) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "0m";
  const mins = Math.ceil(diffMs / 60_000);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}

export interface UsePersistentComposerControllerInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | undefined;
  readonly gitCwd?: string | null | undefined;
  readonly preferredModel?: string | null | undefined;
  readonly rpcClient?: PersistentModeRpcClient | undefined;
  readonly inferenceServers?: ReadonlyArray<InferenceServerSnapshot> | undefined;
}

export interface PersistentComposerController {
  readonly enabled: boolean;
  readonly setEnabled: (next: boolean | ((prev: boolean) => boolean)) => void;
  readonly busy: boolean;
  readonly errorText: string | null;
  readonly activeSession: PersistentSessionSummary | null;
  readonly activeSessionFromOtherThread: boolean;
  readonly detail: PersistentSessionDetail | null;
  readonly isRunning: boolean;
  readonly openArtifact: PersistentReadArtifactResult | null;
  readonly artifactLoading: boolean;
  readonly openArtifactFile: (relativePath: string) => Promise<void>;
  readonly closeArtifact: () => void;
  readonly localServers: ReadonlyArray<InferenceServerSnapshot>;
  readonly selectedServer: InferenceServerSnapshot | null;
  readonly availableModels: InferenceServerSnapshot["models"];
  readonly effectiveModel: string;
  readonly evaluatorModel: string;
  readonly canLaunch: boolean;
  readonly launchBlockedReason: string | null;
  readonly taskKind: PersistentTaskKind;
  readonly timeMode: "until_complete" | "time_boxed";
  readonly executionPolicy: PersistentExecutionPolicy;
  readonly operatingProfile: PersistentOperatingProfile;
  readonly runtimeHours: number;
  readonly maxIterations: number;
  readonly criteriaText: string;
  readonly devRepoPath: string;
  readonly devEnableShellChecks: boolean;
  readonly devTestCommand: string;
  readonly devProtectedPaths: string;
  readonly projectName: string | undefined;
  readonly gitCwd: string | null | undefined;
  readonly setTaskKind: (next: PersistentTaskKind) => void;
  readonly setTimeMode: (next: "until_complete" | "time_boxed") => void;
  readonly setExecutionPolicy: (next: PersistentExecutionPolicy) => void;
  readonly setOperatingProfile: (next: PersistentOperatingProfile) => void;
  readonly setServerId: (next: string) => void;
  readonly setModel: (next: string) => void;
  readonly setEvaluatorModel: (next: string) => void;
  readonly setRuntimeHours: (next: number) => void;
  readonly setMaxIterations: (next: number) => void;
  readonly setCriteriaText: (next: string) => void;
  readonly setDevRepoPath: (next: string) => void;
  readonly setDevEnableShellChecks: (next: boolean) => void;
  readonly setDevTestCommand: (next: string) => void;
  readonly setDevProtectedPaths: (next: string) => void;
  readonly refresh: () => Promise<void>;
  readonly refreshServers: () => Promise<void>;
  readonly submitFromComposer: (promptText: string) => Promise<boolean>;
  readonly pauseActive: () => Promise<void>;
  readonly resumeActive: () => Promise<void>;
  readonly extendActive: () => Promise<void>;
  readonly cancelActive: () => Promise<void>;
}

export function usePersistentComposerController(
  input: UsePersistentComposerControllerInput,
): PersistentComposerController {
  const {
    environmentId,
    threadId,
    projectId,
    projectName,
    gitCwd,
    preferredModel,
    rpcClient,
    inferenceServers,
  } = input;

  const [enabled, setEnabled] = useState(false);
  const [sessions, setSessions] = useState<ReadonlyArray<PersistentSessionSummary>>([]);
  const [activeSessionFromOtherThread, setActiveSessionFromOtherThread] = useState(false);
  const [detail, setDetail] = useState<PersistentSessionDetail | null>(null);
  const [openArtifact, setOpenArtifact] = useState<PersistentReadArtifactResult | null>(null);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const liveServers =
    useAtomValue(serverEnvironment.inferenceServersValueAtom(environmentId)) ??
    NO_INFERENCE_SERVERS;
  const allServers = inferenceServers ?? liveServers;
  const localServers = useMemo(
    () => allServers.filter((s) => s.enabled && s.onThisComputer !== false),
    [allServers],
  );
  const runRefreshServers = useAtomCommand(serverEnvironment.refreshInferenceServers);

  // Parameters
  const [taskKindOverride, setTaskKindOverride] = useState<PersistentTaskKind | null>(null);
  const taskKind: PersistentTaskKind = taskKindOverride ?? (gitCwd ? "development" : "research");
  const [timeMode, setTimeMode] = useState<"until_complete" | "time_boxed">("until_complete");
  const [executionPolicy, setExecutionPolicy] = useState<PersistentExecutionPolicy>(
    gitCwd ? "offline" : "local_with_web",
  );
  const [operatingProfile, setOperatingProfile] = useState<PersistentOperatingProfile>("balanced");
  const [serverId, setServerId] = useState("");
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [evaluatorModel, setEvaluatorModel] = useState("");
  const [runtimeHours, setRuntimeHours] = useState(8);
  const [maxIterations, setMaxIterations] = useState(50);
  const [criteriaText, setCriteriaText] = useState("");
  const [devRepoPathOverride, setDevRepoPathOverride] = useState<string | null>(null);
  const [devEnableShellChecks, setDevEnableShellChecks] = useState(false);
  const [devTestCommand, setDevTestCommand] = useState("vp test run");
  const [devProtectedPaths, setDevProtectedPaths] = useState("tests");

  const devRepoPath = devRepoPathOverride ?? gitCwd ?? "";

  const selectedServer = useMemo(() => {
    if (serverId) {
      const explicit = localServers.find((s) => s.id === serverId);
      if (explicit) return explicit;
    }
    if (preferredModel) {
      const byPreferred = localServers.find((s) => s.models.some((m) => m.id === preferredModel));
      if (byPreferred) return byPreferred;
    }
    return localServers[0] ?? null;
  }, [localServers, preferredModel, serverId]);
  const availableModels = selectedServer?.models ?? [];
  const effectiveModel = useMemo(() => {
    if (!selectedServer || availableModels.length === 0) return "";
    if (modelOverride && availableModels.some((m) => m.id === modelOverride)) {
      return modelOverride;
    }
    if (preferredModel && availableModels.some((m) => m.id === preferredModel)) {
      return preferredModel;
    }
    return availableModels[0]?.id ?? "";
  }, [availableModels, modelOverride, preferredModel, selectedServer]);
  const effectiveEvaluatorModel =
    evaluatorModel && availableModels.some((m) => m.id === evaluatorModel) ? evaluatorModel : "";

  const runList = useAtomCommand(listSessionsCommand);
  const runGet = useAtomCommand(getSessionCommand);
  const runReadArtifact = useAtomCommand(readArtifactCommand);
  const runCreate = useAtomCommand(createSessionCommand);
  const runPause = useAtomCommand(pauseSessionCommand);
  const runResume = useAtomCommand(resumeSessionCommand);
  const runCancel = useAtomCommand(cancelSessionCommand);
  const runSteer = useAtomCommand(steerSessionCommand);
  const runExtend = useAtomCommand(extendDeadlineCommand);

  const refresh = useCallback(async () => {
    try {
      let fromOtherThread = false;
      let list: ReadonlyArray<PersistentSessionSummary> | null = null;
      if (threadId) {
        list = rpcClient
          ? await rpcClient.listSessions({ threadId, limit: 10 })
          : await runList({ environmentId, input: { threadId, limit: 10 } }).then((res) =>
              res._tag === "Success" ? res.value : null,
            );
      }
      // If this thread has no session yet, also surface any active background session running
      // on another thread in this workspace so background runs are never invisible across threads.
      if (!list || list.length === 0) {
        const globalList = rpcClient
          ? await rpcClient.listSessions({ limit: 5 })
          : await runList({ environmentId, input: { limit: 5 } }).then((res) =>
              res._tag === "Success" ? res.value : null,
            );
        const runningGlobal = globalList?.find((s) => isRunningStatus(s.status)) ?? null;
        if (runningGlobal) {
          list = [runningGlobal];
          fromOtherThread = runningGlobal.threadId !== threadId;
        }
      }
      if (list === null) return;
      setSessions(list);
      setActiveSessionFromOtherThread(fromOtherThread);
      const top = list[0];
      if (top) {
        const d = rpcClient
          ? await rpcClient.getSession(top.id)
          : await runGet({ environmentId, input: { sessionId: top.id } }).then((res) =>
              res._tag === "Success" ? res.value : null,
            );
        if (d !== null) setDetail(d);
      } else {
        setDetail(null);
      }
    } catch {
      // Quiet during bootstrap if persistent RPC isn't attached yet
    }
  }, [environmentId, rpcClient, runGet, runList, threadId]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void refresh();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  const activeSession = detail?.session ?? sessions[0] ?? null;
  const isRunning = activeSession !== null && isRunningStatus(activeSession.status);

  useEffect(() => {
    if (!enabled && !isRunning) return;
    const timer = setInterval(() => {
      void refresh();
    }, 5_000);
    return () => {
      clearInterval(timer);
    };
  }, [enabled, isRunning, refresh]);

  const refreshServers = useCallback(async () => {
    await runRefreshServers({ environmentId, input: {} });
  }, [environmentId, runRefreshServers]);

  const launchBlockedReason = useMemo(() => {
    if (isRunning) return null;
    if (!selectedServer) {
      return "Register and enable a local inference server in Settings → Local Models first.";
    }
    if (!effectiveModel) {
      return `No models discovered on ${selectedServer.displayName}. Refresh servers or pull a model.`;
    }
    if (taskKind === "development" && !devRepoPath.trim()) {
      return "Select a Git project or specify a target repository path for Development mode.";
    }
    return null;
  }, [devRepoPath, effectiveModel, isRunning, selectedServer, taskKind]);

  const canLaunch = launchBlockedReason === null;

  const submitFromComposer = useCallback(
    async (promptText: string): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed) {
        setErrorText("Enter a prompt in the chat box to start or steer Persistent Mode.");
        return false;
      }

      // If a persistent session is already running on this thread, treat chat sends as Steering.
      if (activeSession && isRunning) {
        setBusy(true);
        setErrorText(null);
        try {
          if (rpcClient) {
            await rpcClient.steerSession({ sessionId: activeSession.id, instruction: trimmed });
          } else {
            const res = await runSteer({
              environmentId,
              input: { sessionId: activeSession.id, instruction: trimmed },
            });
            if (res._tag !== "Success") {
              setErrorText(formatRpcError(res.cause));
              return false;
            }
          }
          await refresh();
          return true;
        } catch (err) {
          setErrorText(formatRpcError(err));
          return false;
        } finally {
          setBusy(false);
        }
      }

      if (!selectedServer || !effectiveModel) {
        setErrorText(
          launchBlockedReason ??
            "Select an enabled local inference server and model before launching Persistent Mode.",
        );
        return false;
      }

      setBusy(true);
      setErrorText(null);
      try {
        const criteria = criteriaText
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        const payload: PersistentCreateSessionInput = {
          ...(threadId ? { threadId } : {}),
          ...(projectId ? { projectId } : {}),
          taskKind,
          timeMode,
          executionPolicy,
          objective: trimmed,
          acceptanceCriteria: criteria.length > 0 ? criteria : [trimmed],
          harnessId: "local_gateway",
          serverId: InferenceServerId.make(selectedServer.id),
          approvedEndpointUrl: selectedServer.baseUrl,
          model: effectiveModel,
          ...(effectiveEvaluatorModel ? { evaluatorModel: effectiveEvaluatorModel } : {}),
          operatingProfile,
          ...(taskKind === "development" && devRepoPath.trim()
            ? {
                enableShellVerifier: devEnableShellChecks,
                enableArtifactVerifier: !devEnableShellChecks,
                ...(!devEnableShellChecks
                  ? { requiredDeliverables: [{ relativePath: "REPORT.md", minBytes: 200 }] }
                  : {}),
                feedbackMode: "diagnostic" as const,
                development: {
                  sourceRepoPath: devRepoPath.trim(),
                  protectedPaths: devProtectedPaths
                    .split(",")
                    .map((p) => p.trim())
                    .filter(Boolean),
                  shellChecks: devEnableShellChecks
                    ? [
                        {
                          id: "tests",
                          label: "Test suite",
                          kind: "test" as const,
                          command: devTestCommand.trim() || "vp test run",
                        },
                      ]
                    : [],
                  allowTestFileEdits: false,
                  autoCheckpointCommits: true,
                },
              }
            : {}),
          maxRuntimeMs: Math.max(60_000, Math.round(runtimeHours * 3_600_000)),
          maxIterations: Math.max(1, Math.min(500, Math.floor(maxIterations))),
        };
        if (rpcClient) {
          const created = await rpcClient.createSession(payload);
          setDetail(created);
        } else {
          const res = await runCreate({ environmentId, input: payload });
          if (res._tag !== "Success") {
            setErrorText(formatRpcError(res.cause));
            return false;
          }
          setDetail(res.value);
        }
        await refresh();
        return true;
      } catch (err) {
        setErrorText(formatRpcError(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [
      activeSession,
      criteriaText,
      devEnableShellChecks,
      devProtectedPaths,
      devRepoPath,
      devTestCommand,
      effectiveEvaluatorModel,
      effectiveModel,
      environmentId,
      executionPolicy,
      isRunning,
      launchBlockedReason,
      maxIterations,
      operatingProfile,
      projectId,
      refresh,
      rpcClient,
      runCreate,
      runSteer,
      runtimeHours,
      selectedServer,
      taskKind,
      threadId,
      timeMode,
    ],
  );

  const runSessionAction = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      setErrorText(null);
      try {
        await fn();
        await refresh();
      } catch (err) {
        setErrorText(formatRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const pauseActive = useCallback(async () => {
    if (!activeSession) return;
    await runSessionAction(() =>
      rpcClient
        ? rpcClient.pauseSession(activeSession.id)
        : runPause({ environmentId, input: { sessionId: activeSession.id } }),
    );
  }, [activeSession, environmentId, rpcClient, runPause, runSessionAction]);

  const resumeActive = useCallback(async () => {
    if (!activeSession) return;
    await runSessionAction(() =>
      rpcClient
        ? rpcClient.resumeSession(activeSession.id)
        : runResume({ environmentId, input: { sessionId: activeSession.id } }),
    );
  }, [activeSession, environmentId, rpcClient, runResume, runSessionAction]);

  const extendActive = useCallback(async () => {
    if (!activeSession) return;
    await runSessionAction(() =>
      rpcClient
        ? rpcClient.extendDeadline({
            sessionId: activeSession.id,
            extendMs: 2 * 3_600_000,
          })
        : runExtend({
            environmentId,
            input: { sessionId: activeSession.id, extendMs: 2 * 3_600_000 },
          }),
    );
  }, [activeSession, environmentId, rpcClient, runExtend, runSessionAction]);

  const cancelActive = useCallback(async () => {
    if (!activeSession) return;
    await runSessionAction(() =>
      rpcClient
        ? rpcClient.cancelSession(activeSession.id)
        : runCancel({ environmentId, input: { sessionId: activeSession.id } }),
    );
  }, [activeSession, environmentId, rpcClient, runCancel, runSessionAction]);

  const openArtifactFile = useCallback(
    async (relativePath: string) => {
      if (!activeSession) return;
      setArtifactLoading(true);
      setErrorText(null);
      try {
        const res = rpcClient?.readArtifact
          ? await rpcClient.readArtifact({ sessionId: activeSession.id, relativePath })
          : await runReadArtifact({
              environmentId,
              input: { sessionId: activeSession.id, relativePath },
            }).then((r) => {
              if (r._tag !== "Success") throw new Error(formatRpcError(r.cause));
              return r.value;
            });
        setOpenArtifact(res);
      } catch (err) {
        setErrorText(formatRpcError(err));
      } finally {
        setArtifactLoading(false);
      }
    },
    [activeSession, environmentId, rpcClient, runReadArtifact],
  );

  const closeArtifact = useCallback(() => {
    setOpenArtifact(null);
  }, []);

  return {
    enabled,
    setEnabled,
    busy,
    errorText,
    activeSession,
    activeSessionFromOtherThread,
    detail,
    isRunning,
    openArtifact,
    artifactLoading,
    openArtifactFile,
    closeArtifact,
    localServers,
    selectedServer,
    availableModels,
    effectiveModel,
    evaluatorModel: effectiveEvaluatorModel,
    canLaunch,
    launchBlockedReason,
    taskKind,
    timeMode,
    executionPolicy,
    operatingProfile,
    runtimeHours,
    maxIterations,
    criteriaText,
    devRepoPath,
    devEnableShellChecks,
    devTestCommand,
    devProtectedPaths,
    projectName,
    gitCwd,
    setTaskKind: (next) => {
      setTaskKindOverride(next);
      if (next === "research") {
        setExecutionPolicy("local_with_web");
      }
    },
    setTimeMode,
    setExecutionPolicy,
    setOperatingProfile,
    setServerId: (next) => {
      setServerId(next);
      const found = localServers.find((s) => s.id === next);
      if (
        found &&
        found.models.length > 0 &&
        (!modelOverride || !found.models.some((m) => m.id === modelOverride))
      ) {
        setModelOverride(found.models[0]?.id ?? null);
      }
    },
    setModel: (next) => setModelOverride(next),
    setEvaluatorModel,
    setRuntimeHours,
    setMaxIterations,
    setCriteriaText,
    setDevRepoPath: (next) => setDevRepoPathOverride(next),
    setDevEnableShellChecks,
    setDevTestCommand,
    setDevProtectedPaths,
    refresh,
    refreshServers,
    submitFromComposer,
    pauseActive,
    resumeActive,
    extendActive,
    cancelActive,
  };
}

export interface PersistentModeToggleProps {
  readonly enabled: boolean;
  readonly isRunning: boolean;
  readonly currentIteration?: number | undefined;
  readonly maxIterations?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly onToggle: () => void;
  readonly onOpenOvernight?: (() => void) | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly gitCwd?: string | null | undefined;
  readonly inferenceServers?: ReadonlyArray<InferenceServerSnapshot> | undefined;
  readonly launchOvernight?:
    | ((input: OvernightLaunchInput) => Promise<PersistentSessionRecord>)
    | undefined;
  readonly onOvernightLaunched?: ((record: PersistentSessionRecord) => void) | undefined;
  readonly className?: string | undefined;
}

/**
 * Compact toolbar toggle placed directly inside `ChatComposer` (replacing the duplicate
 * QUICK/THINK/DEEP switch while preserving the reasoning dropdown), paired with a clean
 * "Overnight Work" preset launcher button.
 */
export const PersistentModeToggle = memo(function PersistentModeToggle({
  enabled,
  isRunning,
  currentIteration,
  maxIterations,
  disabled,
  onToggle,
  onOpenOvernight,
  environmentId,
  projectId,
  threadId,
  gitCwd,
  inferenceServers,
  launchOvernight,
  onOvernightLaunched,
  className,
}: PersistentModeToggleProps) {
  const [overnightOpen, setOvernightOpen] = useState(false);
  const highlighted = enabled || isRunning;

  const handleOvernightClick = () => {
    if (onOpenOvernight) {
      onOpenOvernight();
      return;
    }
    if (environmentId) {
      setOvernightOpen(true);
    }
  };

  return (
    <div className={cn("inline-flex shrink-0 items-center gap-1", className)}>
      <button
        type="button"
        aria-pressed={enabled}
        aria-label={enabled ? "Disable Persistent Mode" : "Enable Persistent Mode"}
        disabled={disabled}
        onClick={onToggle}
        data-persistent-mode-toggle="true"
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors disabled:opacity-50",
          highlighted
            ? "border-primary/40 bg-primary/10 text-primary"
            : "border-border/70 bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        <RepeatIcon className={cn("size-3.5 shrink-0", isRunning && "animate-spin")} />
        <span data-composer-control-label="">
          {isRunning && currentIteration !== undefined && maxIterations !== undefined
            ? `Persistent · ${currentIteration}/${maxIterations}`
            : "Persistent"}
        </span>
        <span
          data-persistent-alpha-badge="true"
          data-composer-control-label=""
          className="rounded border border-primary/30 bg-primary/10 px-1 py-px text-5xs font-semibold tracking-wide text-primary uppercase"
        >
          ALPHA
        </span>
      </button>

      <button
        type="button"
        disabled={disabled || (!onOpenOvernight && !environmentId)}
        onClick={handleOvernightClick}
        data-overnight-work-launcher="true"
        aria-label="Open Overnight Work launcher"
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <MoonStarIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span data-composer-control-label="">Overnight Work</span>
      </button>

      {environmentId && !onOpenOvernight ? (
        <OvernightWorkDialog
          open={overnightOpen}
          onOpenChange={setOvernightOpen}
          environmentId={environmentId}
          projectId={projectId}
          threadId={threadId}
          gitCwd={gitCwd}
          inferenceServers={inferenceServers}
          launchOvernight={launchOvernight}
          onLaunched={onOvernightLaunched}
        />
      ) : null}
    </div>
  );
});

export interface PersistentComposerPanelProps {
  readonly controller: PersistentComposerController;
  readonly onOpenOvernight?: (() => void) | undefined;
  readonly className?: string | undefined;
}

/**
 * Inline Persistent Mode configuration & live progress bar rendered directly inside the
 * main chat composer card when Persistent Mode is toggled ON or a session exists on this thread.
 */
export const PersistentComposerPanel = memo(function PersistentComposerPanel({
  controller,
  className,
}: PersistentComposerPanelProps) {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showProgressDetails, setShowProgressDetails] = useState(false);
  const { activeSession, detail, enabled, isRunning } = controller;

  if (!enabled && !activeSession) {
    return null;
  }

  const latestVerification = detail?.verifications[0] ?? null;
  const totalTasks = detail?.tasks.length ?? 0;
  const completedTasks = detail?.tasks.filter((t) => t.status === "completed").length ?? 0;
  const totalToolCalls = detail?.iterations.reduce((acc, it) => acc + it.toolCallsCount, 0) ?? 0;

  return (
    <div
      data-persistent-composer-panel="true"
      className={cn(
        "mx-3 mb-2 space-y-2 rounded-lg border border-border/70 bg-muted/25 p-2.5 text-xs sm:mx-4",
        className,
      )}
    >
      {controller.errorText ? (
        <div className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
          {controller.errorText}
        </div>
      ) : null}

      {activeSession ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={cn(
                  "rounded px-1.5 py-0.5 text-3xs font-medium uppercase",
                  isRunning ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground",
                )}
              >
                {activeSession.status.replace(/_/g, " ")}
              </span>
              {controller.activeSessionFromOtherThread ? (
                <span className="rounded border border-border px-1 py-0.5 text-3xs text-muted-foreground">
                  Background
                </span>
              ) : null}
              <span className="truncate font-medium text-foreground">{activeSession.title}</span>
              <span className="text-2xs text-muted-foreground">
                Iter {activeSession.currentIteration}/{activeSession.config.budget.maxIterations} ·{" "}
                {formatRemaining(activeSession.deadlineAt)} left
              </span>
            </div>
            <div className="flex items-center gap-1">
              {isRunning ? (
                <button
                  type="button"
                  disabled={controller.busy}
                  onClick={() => void controller.pauseActive()}
                  className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-2xs hover:bg-accent"
                >
                  <PauseIcon className="size-3" /> Pause
                </button>
              ) : (
                <button
                  type="button"
                  disabled={controller.busy}
                  onClick={() => void controller.resumeActive()}
                  className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-2xs hover:bg-accent"
                >
                  <PlayIcon className="size-3" /> Resume
                </button>
              )}
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => void controller.extendActive()}
                className="rounded border border-border bg-background px-2 py-0.5 text-2xs hover:bg-accent"
              >
                +2h
              </button>
              <button
                type="button"
                disabled={controller.busy}
                onClick={() => void controller.cancelActive()}
                className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-background px-2 py-0.5 text-2xs text-destructive hover:bg-destructive/10"
              >
                <SquareIcon className="size-3" /> Cancel
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
            <span>Model: {activeSession.config.model}</span>
            {activeSession.taskKind === "research" ? (
              <span>
                Sources: {detail?.sources.length ?? 0} · Findings: {detail?.findings.length ?? 0}
              </span>
            ) : (
              <span>
                Tasks: {completedTasks}/{totalTasks} · Tool calls: {totalToolCalls}
              </span>
            )}
            {latestVerification ? (
              <span>
                Score: {latestVerification.aggregateScore ?? 0}/100 (
                {latestVerification.overallPassed ? "PASS" : "NEEDS REVISION"})
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => setShowProgressDetails((prev) => !prev)}
              className="inline-flex items-center gap-0.5 text-foreground/80 underline-offset-2 hover:underline"
            >
              {showProgressDetails ? (
                <ChevronDownIcon className="size-3" />
              ) : (
                <ChevronRightIcon className="size-3" />
              )}
              <span>{showProgressDetails ? "Hide details" : "Tasks & files"}</span>
            </button>
            {isRunning && enabled ? (
              <span className="text-primary">
                Send a message below to steer this active session.
              </span>
            ) : null}
          </div>
          {activeSession.statusReason ? (
            <div className="text-2xs text-muted-foreground">{activeSession.statusReason}</div>
          ) : null}
          {detail?.artifactFiles && detail.artifactFiles.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-3xs font-medium text-muted-foreground">Outputs:</span>
              {detail.artifactFiles.map((file) => {
                const isPrimary = file.relativePath === "REPORT.md";
                const kb =
                  file.bytes >= 1024 ? `${(file.bytes / 1024).toFixed(1)} KB` : `${file.bytes} B`;
                return (
                  <button
                    key={file.relativePath}
                    type="button"
                    disabled={controller.artifactLoading}
                    onClick={() => void controller.openArtifactFile(file.relativePath)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded border px-2 py-0.5 text-2xs transition-colors",
                      isPrimary
                        ? "border-primary/40 bg-primary/10 font-medium text-primary hover:bg-primary/15"
                        : "border-border bg-background text-foreground/85 hover:bg-accent",
                    )}
                  >
                    <FileTextIcon className="size-3" />
                    <span>{file.relativePath}</span>
                    <span className="text-3xs opacity-70">{kb}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {controller.openArtifact ? (
            <div
              data-persistent-artifact-viewer="true"
              className="space-y-1.5 rounded-md border border-border bg-background p-2.5"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 pb-1.5">
                <div className="flex items-center gap-1.5 text-2xs font-medium text-foreground">
                  <FileTextIcon className="size-3.5 text-primary" />
                  <span>{controller.openArtifact.relativePath}</span>
                  <span className="text-3xs font-normal text-muted-foreground">
                    ({(controller.openArtifact.bytes / 1024).toFixed(1)} KB
                    {controller.openArtifact.truncated ? ", truncated" : ""})
                  </span>
                </div>
                <button
                  type="button"
                  aria-label="Close artifact viewer"
                  onClick={controller.closeArtifact}
                  className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
              <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-foreground">
                {controller.openArtifact.content}
              </pre>
            </div>
          ) : null}
          {showProgressDetails ? (
            <div className="space-y-1 rounded border border-border/60 bg-background/70 p-2 text-2xs">
              <div className="truncate text-muted-foreground">
                Artifacts: <code>{activeSession.artifactDir}</code>
              </div>
              {detail && detail.tasks.length > 0 ? (
                <ul className="space-y-0.5">
                  {detail.tasks.map((t) => (
                    <li key={t.id} className="flex items-center gap-1.5">
                      <span className="text-3xs uppercase text-muted-foreground">
                        [{t.status === "completed" ? "done" : t.status}]
                      </span>
                      <span className="truncate text-foreground">{t.title}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-muted-foreground">No structured tasks recorded yet.</div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {enabled && !isRunning ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <span>
                Persistent Mode
                {controller.projectName ? ` · ${controller.projectName}` : ""}
              </span>
              <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-px text-4xs font-semibold tracking-wide text-primary uppercase">
                ALPHA · In Testing
              </span>
            </span>
            <span className="text-muted-foreground">
              Experimental local-first autonomous loop — type your objective below and press Enter
            </span>
          </div>

          {controller.localServers.length === 0 ? (
            <div className="flex items-start justify-between gap-2 rounded border border-border bg-background/80 p-2 text-2xs text-foreground">
              <span>
                No enabled local inference server is registered yet. Open{" "}
                <strong>Settings → Local Models</strong> to add/enable your local server (e.g.
                Ollama at <code>http://127.0.0.1:11434/v1</code>), then click Refresh.
              </span>
              <button
                type="button"
                onClick={() => void controller.refreshServers()}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-1 text-3xs hover:bg-accent"
              >
                <RefreshCwIcon className="size-3" /> Refresh
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              <div className="flex items-center gap-1">
                <select
                  aria-label="Registered local inference server"
                  value={controller.selectedServer?.id ?? ""}
                  onChange={(e) => controller.setServerId(e.target.value)}
                  className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-2xs"
                >
                  {controller.localServers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} ({s.baseUrl})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label="Refresh registered local servers"
                  onClick={() => void controller.refreshServers()}
                  className="inline-flex h-7 shrink-0 items-center justify-center rounded border border-border bg-background px-1.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <RefreshCwIcon className="size-3" />
                </button>
              </div>

              <select
                aria-label="Local executor model"
                value={controller.effectiveModel}
                disabled={controller.availableModels.length === 0}
                onChange={(e) => controller.setModel(e.target.value)}
                className="h-7 rounded border border-border bg-background px-1.5 text-2xs disabled:opacity-60"
              >
                {controller.availableModels.length === 0 ? (
                  <option value="">No models discovered on server</option>
                ) : (
                  controller.availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Persistent task kind"
              value={controller.taskKind}
              onChange={(e) => controller.setTaskKind(e.target.value as PersistentTaskKind)}
              className="h-7 rounded border border-border bg-background px-1.5 text-2xs"
            >
              <option value="research">Research</option>
              <option value="general">General</option>
              <option value="development">Development</option>
            </select>

            <label className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-2xs">
              <span className="text-muted-foreground">Hrs</span>
              <input
                type="number"
                aria-label="Max runtime hours"
                min={0.5}
                max={24}
                step={0.5}
                value={controller.runtimeHours}
                onChange={(e) => controller.setRuntimeHours(Number(e.target.value) || 8)}
                className="w-10 bg-transparent text-right outline-none"
              />
            </label>

            <button
              type="button"
              data-persistent-advanced-toggle="true"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((prev) => !prev)}
              className="ml-auto inline-flex h-7 items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {showAdvanced ? (
                <ChevronDownIcon className="size-3" />
              ) : (
                <ChevronRightIcon className="size-3" />
              )}
              <span>Advanced settings</span>
            </button>
          </div>

          {showAdvanced ? (
            <div
              data-persistent-advanced-panel="true"
              className="space-y-2 border-t border-border/60 pt-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  aria-label="Local evaluator model (optional)"
                  value={controller.evaluatorModel}
                  disabled={controller.availableModels.length === 0}
                  onChange={(e) => controller.setEvaluatorModel(e.target.value)}
                  className="h-7 rounded border border-border bg-background px-1.5 text-2xs disabled:opacity-60"
                >
                  <option value="">Evaluator: Solo / None</option>
                  {controller.availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      Eval: {m.id}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Execution policy"
                  value={controller.executionPolicy}
                  onChange={(e) =>
                    controller.setExecutionPolicy(e.target.value as PersistentExecutionPolicy)
                  }
                  className="h-7 rounded border border-border bg-background px-1.5 text-2xs"
                >
                  <option value="local_with_web">Local + Web</option>
                  <option value="offline">Offline Only</option>
                </select>

                <select
                  aria-label="Time mode"
                  value={controller.timeMode}
                  onChange={(e) =>
                    controller.setTimeMode(e.target.value as "until_complete" | "time_boxed")
                  }
                  className="h-7 rounded border border-border bg-background px-1.5 text-2xs"
                >
                  <option value="until_complete">Until complete</option>
                  <option value="time_boxed">Time-boxed</option>
                </select>

                <select
                  aria-label="Resource profile"
                  value={controller.operatingProfile}
                  onChange={(e) =>
                    controller.setOperatingProfile(e.target.value as PersistentOperatingProfile)
                  }
                  className="h-7 rounded border border-border bg-background px-1.5 text-2xs"
                >
                  <option value="background">Background</option>
                  <option value="balanced">Balanced</option>
                  <option value="performance">Performance</option>
                  <option value="overnight">Overnight</option>
                  <option value="experimental">Experimental</option>
                </select>

                <label className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-2xs">
                  <span className="text-muted-foreground">Iters</span>
                  <input
                    type="number"
                    aria-label="Max iterations"
                    min={1}
                    max={200}
                    value={controller.maxIterations}
                    onChange={(e) => controller.setMaxIterations(Number(e.target.value) || 50)}
                    className="w-10 bg-transparent text-right outline-none"
                  />
                </label>
              </div>

              <textarea
                rows={2}
                value={controller.criteriaText}
                onChange={(e) => controller.setCriteriaText(e.target.value)}
                placeholder="Optional acceptance criteria (one per line; defaults to your chat prompt)..."
                className="w-full rounded border border-border bg-background p-1.5 text-2xs"
              />
              {controller.taskKind === "development" ? (
                <div className="space-y-1.5">
                  <label className="inline-flex items-center gap-1.5 text-2xs text-foreground">
                    <input
                      type="checkbox"
                      checked={controller.devEnableShellChecks}
                      onChange={(e) => controller.setDevEnableShellChecks(e.target.checked)}
                    />
                    <span>
                      Run shell test command on verification (leave unchecked for codebase audits /
                      reviews)
                    </span>
                  </label>
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                    <input
                      type="text"
                      aria-label="Target Git repository path"
                      value={controller.devRepoPath}
                      onChange={(e) => controller.setDevRepoPath(e.target.value)}
                      placeholder="Source Git repo path"
                      className="h-7 rounded border border-border bg-background px-2 text-2xs"
                    />
                    <input
                      type="text"
                      aria-label="Verification test command"
                      disabled={!controller.devEnableShellChecks}
                      value={controller.devTestCommand}
                      onChange={(e) => controller.setDevTestCommand(e.target.value)}
                      placeholder="Test command (e.g. vp test run)"
                      className="h-7 rounded border border-border bg-background px-2 text-2xs disabled:opacity-50"
                    />
                    <input
                      type="text"
                      aria-label="Protected paths"
                      value={controller.devProtectedPaths}
                      onChange={(e) => controller.setDevProtectedPaths(e.target.value)}
                      placeholder="Protected paths (comma-sep)"
                      className="h-7 rounded border border-border bg-background px-2 text-2xs"
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
