import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@alstead/client-runtime/state/shell";
import type { EnvironmentId, MessageId, ProjectId, ThreadId } from "@alstead/contracts";

import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import type { WatchPromptAckCode, WatchPromptAckPayload } from "./ambientBridge";

export const WATCH_TARGET_OFFLINE_CODE: WatchPromptAckCode = "TARGET_OFFLINE";
export const WATCH_TARGET_OFFLINE_DETAIL = "Selected computer is offline — nothing was sent.";
export const WATCH_NO_PROJECT_DETAIL = "Open Alstead on your phone and connect a computer first.";
export const WATCH_THREAD_UNAVAILABLE_DETAIL =
  "Selected thread is no longer available — nothing was sent.";

export interface AmbientProjectSnapshot {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly computerLabel: string;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadTitle: string | null;
  readonly statusWord: string;
  readonly statusTone: "working" | "waiting" | "failed" | "done" | "idle";
  readonly subtitle: string;
}

export interface AmbientSyncPayload {
  readonly updatedAt: number;
  readonly projects: ReadonlyArray<AmbientProjectSnapshot>;
}

export interface IncomingWatchVoicePrompt {
  readonly clientMessageId: string;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly transcript: string;
}

export function ambientProjectKey(environmentId: string, projectId: string): string {
  return `${environmentId}::${projectId}`;
}

function threadStatusPresentation(thread: EnvironmentThreadShell | null): {
  readonly statusWord: string;
  readonly statusTone: AmbientProjectSnapshot["statusTone"];
} {
  if (!thread) {
    return { statusWord: "Idle", statusTone: "idle" };
  }
  const latestRun = thread.latestRun;
  if (latestRun?.status === "failed") {
    return { statusWord: "Failed", statusTone: "failed" };
  }
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return { statusWord: "Needs you", statusTone: "waiting" };
  }
  if (
    latestRun?.status === "running" ||
    latestRun?.status === "preparing" ||
    latestRun?.status === "starting" ||
    latestRun?.status === "queued"
  ) {
    return { statusWord: "Working", statusTone: "working" };
  }
  return { statusWord: "Idle", statusTone: "idle" };
}

export function buildAmbientSyncPayload(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly now?: number;
}): AmbientSyncPayload {
  const envById = new Map(input.environments.map((env) => [env.environmentId, env]));
  const latestThreadByProject = new Map<string, EnvironmentThreadShell>();

  for (const thread of input.threads) {
    if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
    const key = ambientProjectKey(thread.environmentId, thread.projectId);
    const existing = latestThreadByProject.get(key);
    if (!existing || thread.updatedAt > existing.updatedAt) {
      latestThreadByProject.set(key, thread);
    }
  }

  const snapshots: AmbientProjectSnapshot[] = [];
  for (const project of input.projects) {
    if (project.isScratch) continue;
    const key = ambientProjectKey(project.environmentId, project.id);
    const activeThread = latestThreadByProject.get(key) ?? null;
    const env = envById.get(project.environmentId);
    const { statusWord, statusTone } = threadStatusPresentation(activeThread);
    const subtitle = activeThread
      ? activeThread.title
      : "Tap Speak to start a thread in this project";

    snapshots.push({
      key,
      environmentId: project.environmentId,
      projectId: project.id,
      projectTitle: project.title,
      computerLabel: env?.environmentLabel ?? "Computer",
      activeThreadId: activeThread?.id ?? null,
      activeThreadTitle: activeThread?.title ?? null,
      statusWord,
      statusTone,
      subtitle,
    });
  }

  // Sort working / needs-you projects first, then alphabetically.
  const rank = (tone: AmbientProjectSnapshot["statusTone"]) => {
    switch (tone) {
      case "waiting":
        return 0;
      case "failed":
        return 1;
      case "working":
        return 2;
      default:
        return 3;
    }
  };
  snapshots.sort((a, b) => {
    const r = rank(a.statusTone) - rank(b.statusTone);
    return r !== 0 ? r : a.projectTitle.localeCompare(b.projectTitle);
  });

  return {
    updatedAt: input.now ?? Date.now(),
    projects: snapshots,
  };
}

export function parseIncomingWatchVoicePrompt(rawJson: string): IncomingWatchVoicePrompt | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const transcript = typeof parsed.transcript === "string" ? parsed.transcript.trim() : "";
    if (!transcript) return null;
    const clientMessageId =
      typeof parsed.clientMessageId === "string" && parsed.clientMessageId.trim().length > 0
        ? parsed.clientMessageId.trim()
        : `watch_${Date.now()}`;
    return {
      clientMessageId,
      environmentId:
        typeof parsed.environmentId === "string" && parsed.environmentId.trim().length > 0
          ? (parsed.environmentId.trim() as EnvironmentId)
          : null,
      projectId:
        typeof parsed.projectId === "string" && parsed.projectId.trim().length > 0
          ? (parsed.projectId.trim() as ProjectId)
          : null,
      threadId:
        typeof parsed.threadId === "string" && parsed.threadId.trim().length > 0
          ? (parsed.threadId.trim() as ThreadId)
          : null,
      transcript,
    };
  } catch {
    return null;
  }
}

export type WatchPromptTargetResolution =
  | {
      readonly ok: true;
      readonly target: AmbientProjectSnapshot;
    }
  | {
      readonly ok: false;
      readonly code: WatchPromptAckCode;
      readonly projectTitle: string;
      readonly detail: string;
    };

/**
 * Resolves the target project for an incoming Wear OS voice/quick-action prompt.
 *
 * Security / safety invariant (BUG-003):
 * When the watch prompt specifies an explicit `environmentId` or `projectId`,
 * NEVER silently fall back to `projects[0]` (another project/computer). If the
 * targeted project is missing or its computer is offline, fail closed with
 * `TARGET_OFFLINE` so zero messages are dispatched to unrelated projects.
 */
export function resolveWatchPromptTarget(input: {
  readonly prompt: IncomingWatchVoicePrompt;
  readonly projects: ReadonlyArray<AmbientProjectSnapshot>;
  readonly environments: ReadonlyArray<ConnectedEnvironmentSummary>;
}): WatchPromptTargetResolution {
  const { prompt, projects, environments } = input;
  const envById = new Map(environments.map((env) => [env.environmentId, env]));
  const isEnvironmentOnline = (environmentId: EnvironmentId): boolean =>
    envById.get(environmentId)?.connectionState === "connected";

  const hasExplicitTarget = prompt.environmentId !== null || prompt.projectId !== null;
  if (hasExplicitTarget) {
    if (prompt.environmentId === null || prompt.projectId === null) {
      return {
        ok: false,
        code: WATCH_TARGET_OFFLINE_CODE,
        projectTitle: "Alstead",
        detail: WATCH_TARGET_OFFLINE_DETAIL,
      };
    }

    const exact = projects.find(
      (item) => item.environmentId === prompt.environmentId && item.projectId === prompt.projectId,
    );
    if (!exact || !isEnvironmentOnline(exact.environmentId)) {
      return {
        ok: false,
        code: WATCH_TARGET_OFFLINE_CODE,
        projectTitle: exact?.projectTitle ?? "Alstead",
        detail: WATCH_TARGET_OFFLINE_DETAIL,
      };
    }

    return { ok: true, target: exact };
  }

  // Only when the watch had no target pinned at all (e.g. cold launch before initial sync)
  // may we route to an online project — never to an offline environment.
  const firstOnline = projects.find((item) => isEnvironmentOnline(item.environmentId));
  if (!firstOnline) {
    return {
      ok: false,
      code: projects.length > 0 ? WATCH_TARGET_OFFLINE_CODE : "NO_PROJECT",
      projectTitle: "Alstead",
      detail: projects.length > 0 ? WATCH_TARGET_OFFLINE_DETAIL : WATCH_NO_PROJECT_DETAIL,
    };
  }

  return { ok: true, target: firstOnline };
}

export interface WatchPromptDispatchInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | null;
  readonly text: string;
}

export interface WatchPromptDispatchResult {
  readonly ok: boolean;
  readonly code?: WatchPromptAckCode;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string;
  readonly userMessageId?: MessageId | null;
  readonly error?: string;
}

export interface WatchPromptHandlingOutcome {
  readonly handled: boolean;
  readonly dispatched: boolean;
  readonly prompt?: IncomingWatchVoicePrompt;
  readonly target?: AmbientProjectSnapshot;
  readonly preDispatchThreadId?: ThreadId | null;
  readonly result?: WatchPromptDispatchResult;
}

/**
 * Pure coordinator handler for incoming Wear OS voice/quick-action prompts.
 * Parses the payload, enforces fail-closed target resolution, dispatches only
 * when the exact target is online, and emits a structured acknowledgement back
 * to the watch.
 */
export async function handleIncomingWatchVoicePrompt(input: {
  readonly rawJson: string;
  readonly projects: ReadonlyArray<AmbientProjectSnapshot>;
  readonly environments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly shapeTranscript?: (environmentId: EnvironmentId, transcript: string) => Promise<string>;
  readonly dispatchPrompt: (
    request: WatchPromptDispatchInput,
  ) => Promise<WatchPromptDispatchResult>;
  readonly sendAck: (ack: WatchPromptAckPayload) => void;
}): Promise<WatchPromptHandlingOutcome> {
  const prompt = parseIncomingWatchVoicePrompt(input.rawJson);
  if (!prompt) {
    return { handled: false, dispatched: false };
  }

  const resolution = resolveWatchPromptTarget({
    prompt,
    projects: input.projects,
    environments: input.environments,
  });

  if (!resolution.ok) {
    input.sendAck({
      clientMessageId: prompt.clientMessageId,
      status: "error",
      code: resolution.code,
      projectTitle: resolution.projectTitle,
      threadTitle: "",
      detail: resolution.detail,
    });
    return { handled: true, dispatched: false, prompt };
  }

  const { target } = resolution;
  const preDispatchThreadId = prompt.threadId ?? target.activeThreadId;
  let promptText = prompt.transcript;
  if (input.shapeTranscript) {
    try {
      const shaped = (await input.shapeTranscript(target.environmentId, prompt.transcript)).trim();
      if (shaped.length > 0) promptText = shaped;
    } catch {
      // Fail open to the raw watch transcript if post-processing is unavailable or times out.
    }
  }
  const result = await input.dispatchPrompt({
    environmentId: target.environmentId,
    projectId: target.projectId,
    threadId: preDispatchThreadId,
    text: promptText,
  });

  input.sendAck({
    clientMessageId: prompt.clientMessageId,
    status: result.ok ? "sent" : "error",
    ...(result.code ? { code: result.code } : {}),
    projectTitle: target.projectTitle,
    threadTitle: result.threadTitle || target.projectTitle,
    ...(result.error ? { detail: result.error } : {}),
  });

  return {
    handled: true,
    dispatched: true,
    prompt,
    target,
    preDispatchThreadId,
    result,
  };
}

export type AmbientDispatchTargetResolution =
  | {
      readonly ok: true;
      readonly project: EnvironmentProject;
      readonly targetThread: EnvironmentThreadShell | null;
    }
  | {
      readonly ok: false;
      readonly code: WatchPromptAckCode;
      readonly threadTitle: string;
      readonly error: string;
    };

/**
 * Resolves the environment, project, and thread for an ambient voice dispatch.
 * Fails closed when the computer is offline, the project is missing, or an
 * explicit `threadId` is no longer present (never silently routing an explicit
 * thread target to a different thread).
 */
export function resolveAmbientDispatchTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environments: ReadonlyArray<ConnectedEnvironmentSummary>;
}): AmbientDispatchTargetResolution {
  const targetEnv = input.environments.find((env) => env.environmentId === input.environmentId);
  const project = input.projects.find(
    (item) => item.environmentId === input.environmentId && item.id === input.projectId,
  );

  if (!targetEnv || targetEnv.connectionState !== "connected" || !project) {
    return {
      ok: false,
      code: WATCH_TARGET_OFFLINE_CODE,
      threadTitle: project?.title ?? "",
      error: WATCH_TARGET_OFFLINE_DETAIL,
    };
  }

  const projectThreads = input.threads
    .filter(
      (item) =>
        item.environmentId === input.environmentId &&
        item.projectId === input.projectId &&
        item.archivedAt === null &&
        item.deletedAt === null,
    )
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

  if (input.threadId) {
    const exactThread = projectThreads.find((item) => item.id === input.threadId);
    if (!exactThread) {
      return {
        ok: false,
        code: WATCH_TARGET_OFFLINE_CODE,
        threadTitle: project.title,
        error: WATCH_THREAD_UNAVAILABLE_DETAIL,
      };
    }
    return {
      ok: true,
      project,
      targetThread: exactThread,
    };
  }

  return {
    ok: true,
    project,
    targetThread: projectThreads[0] ?? null,
  };
}

export interface ProjectionMessageLike {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly streaming?: boolean;
  readonly runId?: string | null;
}

export interface AssistantBaseline {
  readonly lastAssistantMessageId: string | null;
  readonly assistantCount: number;
}

export interface ExtractAssistantReplyOptions {
  /** Exact assistant message ID reported by the finished run, if known. */
  readonly assistantMessageId?: string | null;
  /** Dispatched user message ID; when present, only replies strictly after it qualify. */
  readonly afterUserMessageId?: string | null;
  /** Run ID of the newly finished run (used when distinct from initialRunId). */
  readonly targetRunId?: string | null;
  /** Run ID that existed prior to dispatch. */
  readonly initialRunId?: string | null;
  /** Last non-empty assistant message ID captured before dispatch. */
  readonly previousAssistantMessageId?: string | null;
  /** Number of non-empty assistant messages captured before dispatch. */
  readonly previousAssistantCount?: number | null;
  /** Whether an in-flight streaming assistant message may be returned. Defaults to true. */
  readonly allowStreaming?: boolean;
}

export interface WatchedRunBaseline {
  readonly initialUpdatedAt: string;
  readonly initialRunId: string | null;
  readonly initialRunWasActive: boolean;
  readonly initialNeedsUser: boolean;
}

export function isActiveRunStatus(status: string | null | undefined): boolean {
  return (
    status === "running" ||
    status === "preparing" ||
    status === "starting" ||
    status === "queued" ||
    status === "waiting"
  );
}

export function isTerminalRunStatus(status: string | null | undefined): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "rolled_back"
  );
}

/**
 * Determines whether a watch-dispatched turn has actually reached a finished or
 * needs-user state without falsely triggering on an older completed run that was
 * already on the thread at dispatch time.
 */
export function isWatchedRunFinished(
  shell: Pick<
    EnvironmentThreadShell,
    "updatedAt" | "latestRun" | "hasPendingApprovals" | "hasPendingUserInput"
  >,
  baseline: WatchedRunBaseline,
): boolean {
  const latestRun = shell.latestRun;
  const needsUser = shell.hasPendingApprovals || shell.hasPendingUserInput;
  const runChanged = latestRun !== null && latestRun.runId !== baseline.initialRunId;

  if (runChanged) {
    return needsUser || isTerminalRunStatus(latestRun.status);
  }

  if (shell.updatedAt === baseline.initialUpdatedAt) {
    return false;
  }

  if (baseline.initialRunWasActive) {
    return (!baseline.initialNeedsUser && needsUser) || isTerminalRunStatus(latestRun?.status);
  }

  return !baseline.initialNeedsUser && needsUser;
}

export function snapshotAssistantBaseline(
  messages: ReadonlyArray<ProjectionMessageLike> | null | undefined,
): AssistantBaseline {
  if (!messages || messages.length === 0) {
    return { lastAssistantMessageId: null, assistantCount: 0 };
  }
  let assistantCount = 0;
  let lastAssistantMessageId: string | null = null;
  for (const msg of messages) {
    if (msg?.role === "assistant" && msg.text.trim().length > 0) {
      assistantCount += 1;
      if (msg.id) {
        lastAssistantMessageId = msg.id;
      }
    }
  }
  return { lastAssistantMessageId, assistantCount };
}

/**
 * Extracts the latest non-empty assistant message text from a thread projection
 * so the Wear OS watch receives the agent's real response instead of a
 * generic thread title stub. When `options` are provided, strictly filters out
 * stale previous-turn assistant messages.
 */
export function extractLatestAssistantReplyText(
  messages: ReadonlyArray<ProjectionMessageLike> | null | undefined,
  options?: ExtractAssistantReplyOptions,
): string | null {
  if (!messages || messages.length === 0) return null;

  if (!options) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const msg = messages[index];
      if (msg?.role === "assistant" && msg.text.trim().length > 0) {
        return msg.text;
      }
    }
    return null;
  }

  const allowStreaming = options.allowStreaming ?? true;
  const isUsableAssistant = (
    msg: ProjectionMessageLike | undefined,
  ): msg is ProjectionMessageLike =>
    msg !== undefined &&
    msg.role === "assistant" &&
    msg.text.trim().length > 0 &&
    (allowStreaming || msg.streaming !== true);

  // 1. Exact assistant message ID reported by the newly completed run.
  if (
    options.assistantMessageId &&
    options.assistantMessageId !== options.previousAssistantMessageId
  ) {
    const exact = messages.find((msg) => msg?.id === options.assistantMessageId);
    if (exact) {
      return isUsableAssistant(exact) ? exact.text : null;
    }
  }

  // 2. Strictly after the user message dispatched for this turn.
  if (options.afterUserMessageId) {
    const userIndex = messages.findIndex((msg) => msg?.id === options.afterUserMessageId);
    if (userIndex >= 0) {
      for (let index = messages.length - 1; index > userIndex; index -= 1) {
        const msg = messages[index];
        if (isUsableAssistant(msg)) {
          return msg.text;
        }
      }
      return null;
    }
  }

  // 3. Match by new run ID if distinct from the pre-dispatch run ID.
  if (options.targetRunId && options.targetRunId !== options.initialRunId) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const msg = messages[index];
      if (msg?.runId === options.targetRunId && isUsableAssistant(msg)) {
        return msg.text;
      }
    }
  }

  // If we dispatched a known userMessageId and it has not appeared in the projection
  // yet (and neither assistantMessageId nor targetRunId matched), the projection is
  // still catching up — do not fall back to an older previous-turn assistant message.
  if (options.afterUserMessageId) {
    return null;
  }

  // 4. Fallback baseline guard using assistant message count & last assistant ID.
  let nonEmptyAssistantCount = 0;
  for (const msg of messages) {
    if (msg?.role === "assistant" && msg.text.trim().length > 0) {
      nonEmptyAssistantCount += 1;
    }
  }
  if (
    options.previousAssistantCount != null &&
    nonEmptyAssistantCount <= options.previousAssistantCount
  ) {
    return null;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const msg = messages[index];
    if (msg?.role === "assistant" && msg.text.trim().length > 0) {
      if (options.previousAssistantMessageId && msg.id === options.previousAssistantMessageId) {
        return null;
      }
      return isUsableAssistant(msg) ? msg.text : null;
    }
  }
  return null;
}

/**
 * Strips markdown formatting (fenced code blocks, inline code, links, bold/italic,
 * headings) and trims to a natural spoken/readable summary for the watch Chat & TTS.
 */
export function summarizeReplyForWatch(text: string, maxChars = 240): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " [code updated] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}
