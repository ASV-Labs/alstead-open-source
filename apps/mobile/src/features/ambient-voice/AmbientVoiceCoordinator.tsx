import { postProcessEnvironmentTranscript } from "@alstead/client-runtime/voice-input";
import type { EnvironmentId, MessageId, ThreadId } from "@alstead/contracts";
import { resolveSpeechPostProcessingAvailability } from "@alstead/shared/serverSettings";
import Constants from "expo-constants";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";

import * as Runtime from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects, useThreadShells } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useThreadDetail, useThreadProjection } from "../../state/use-thread-detail";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";
import {
  drainPendingWatchPrompts,
  sendWatchAgentReply,
  sendWatchPromptAck,
  subscribeToWatchPrompts,
  subscribeToWatchSyncRequests,
  syncAmbientWidgetAndWatchState,
} from "./ambientBridge";
import {
  buildAmbientSyncPayload,
  extractLatestAssistantReplyText,
  handleIncomingWatchVoicePrompt,
  isActiveRunStatus,
  isWatchedRunFinished,
  snapshotAssistantBaseline,
  summarizeReplyForWatch,
  type AssistantBaseline,
} from "./ambientState";
import { useAmbientDispatch } from "./useAmbientDispatch";

/**
 * Bounded grace wait after a run transitions to completed/failed/needs-user so
 * `useThreadProjection` has time to deliver the new assistant message before we
 * fall back to a generic completion line.
 */
const REPLY_EXTRACTION_GRACE_MS = 2_500;
const MAX_WATCHED_THREADS = 6;

interface WatchedWatchThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly clientMessageId: string;
  readonly userMessageId: MessageId | null;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly initialUpdatedAt: string;
  readonly initialRunId: string | null;
  readonly initialRunWasActive: boolean;
  readonly initialNeedsUser: boolean;
  readonly initialAssistantMessageId: string | null;
  readonly initialVisibleMessageUpdatedAt: string | null;
}

function resolveAppScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  if (Array.isArray(scheme) && typeof scheme[0] === "string" && scheme[0].length > 0) {
    return scheme[0];
  }
  if (typeof scheme === "string" && scheme.length > 0) {
    return scheme;
  }
  return "alstead";
}

/**
 * Headless observer that subscribes to the detail projection of a single
 * watch-initiated thread so the Wear OS watch receives the agent's
 * ACTUAL latest assistant response (cleaned for chat & TTS) when finished.
 */
function WatchThreadReplyObserver(props: {
  readonly tracked: WatchedWatchThread;
  readonly onDelivered: (key: string, clientMessageId: string) => void;
}) {
  const { tracked, onDelivered } = props;
  const threads = useThreadShells();
  // Keep detail subscription active while watching this thread.
  useThreadDetail({ environmentId: tracked.environmentId, threadId: tracked.threadId });
  const projection = useThreadProjection({
    environmentId: tracked.environmentId,
    threadId: tracked.threadId,
  });
  const deliveredRef = useRef(false);
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const baselineRef = useRef<AssistantBaseline | null>(null);
  const latestDeliveryRef = useRef<{
    readonly threadTitle: string;
    readonly statusWord: string;
    readonly fallback: string;
    readonly visibleFallback: string | null;
    readonly streamingText: string | null;
    readonly finalizedText: string | null;
  } | null>(null);

  const shell = useMemo(
    () =>
      threads.find((t) => t.environmentId === tracked.environmentId && t.id === tracked.threadId) ??
      null,
    [threads, tracked.environmentId, tracked.threadId],
  );

  const deliverNow = useCallback(
    (payload: {
      readonly threadTitle: string;
      readonly statusWord: string;
      readonly replyText: string;
    }) => {
      if (deliveredRef.current) return;
      deliveredRef.current = true;
      if (graceTimerRef.current !== null) {
        clearTimeout(graceTimerRef.current);
        graceTimerRef.current = null;
      }
      sendWatchAgentReply({
        clientMessageId: tracked.clientMessageId,
        projectTitle: tracked.projectTitle,
        threadTitle: payload.threadTitle,
        statusWord: payload.statusWord,
        replyText: summarizeReplyForWatch(payload.replyText),
      });
      onDelivered(tracked.key, tracked.clientMessageId);
    },
    [onDelivered, tracked.clientMessageId, tracked.key, tracked.projectTitle],
  );

  // Clean up any pending grace timeout if the observer unmounts.
  useEffect(() => {
    return () => {
      if (graceTimerRef.current !== null) {
        clearTimeout(graceTimerRef.current);
        graceTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (deliveredRef.current || !shell) return;

    const finished = isWatchedRunFinished(shell, tracked);
    const messages = projection?.projection.messages;

    // Capture the pre-completion assistant message baseline once projection loads
    // before the run finishes, so we never leak a previous turn's assistant text.
    if (!finished && baselineRef.current === null && messages) {
      baselineRef.current = snapshotAssistantBaseline(messages);
    }

    if (!finished) return;

    const latestStatus = shell.latestRun?.status;
    const needsUser = shell.hasPendingApprovals || shell.hasPendingUserInput;
    const statusWord = needsUser
      ? "Needs you"
      : latestStatus === "failed"
        ? "Failed"
        : latestStatus === "interrupted" || latestStatus === "cancelled"
          ? "Stopped"
          : "Done";

    const extractOptions = {
      assistantMessageId: shell.latestRun?.assistantMessageId ?? null,
      afterUserMessageId: tracked.userMessageId,
      targetRunId: shell.latestRun?.runId ?? null,
      initialRunId: tracked.initialRunId,
      previousAssistantMessageId:
        baselineRef.current?.lastAssistantMessageId ?? tracked.initialAssistantMessageId,
      previousAssistantCount: baselineRef.current?.assistantCount ?? null,
    };

    const finalizedText = extractLatestAssistantReplyText(messages, {
      ...extractOptions,
      allowStreaming: false,
    });
    const streamingText =
      finalizedText ??
      extractLatestAssistantReplyText(messages, {
        ...extractOptions,
        allowStreaming: true,
      });

    const visibleFallback =
      shell.latestVisibleMessage &&
      shell.latestVisibleMessage.text.trim().length > 0 &&
      shell.latestVisibleMessage.updatedAt !== tracked.initialVisibleMessageUpdatedAt
        ? shell.latestVisibleMessage.text
        : null;

    const fallback = needsUser
      ? `Agent in ${tracked.projectTitle} needs your approval on "${shell.title}".`
      : latestStatus === "failed"
        ? `Run failed in ${tracked.projectTitle} on "${shell.title}".`
        : latestStatus === "interrupted" || latestStatus === "cancelled"
          ? `Run stopped in ${tracked.projectTitle} on "${shell.title}".`
          : `Finished in ${tracked.projectTitle}: ${shell.title}`;

    latestDeliveryRef.current = {
      threadTitle: shell.title,
      statusWord,
      fallback,
      visibleFallback,
      streamingText,
      finalizedText,
    };

    // Deliver immediately as soon as the new finalized assistant message arrives.
    if (finalizedText !== null) {
      deliverNow({
        threadTitle: shell.title,
        statusWord,
        replyText: finalizedText,
      });
      return;
    }

    // Projection is still catching up: wait up to REPLY_EXTRACTION_GRACE_MS once
    // (never resetting the deadline on intermediate renders), then deliver the best
    // available text.
    if (graceTimerRef.current === null) {
      graceTimerRef.current = setTimeout(() => {
        graceTimerRef.current = null;
        const latest = latestDeliveryRef.current;
        if (!latest) return;
        deliverNow({
          threadTitle: latest.threadTitle,
          statusWord: latest.statusWord,
          replyText:
            latest.finalizedText ??
            latest.streamingText ??
            latest.visibleFallback ??
            latest.fallback,
        });
      }, REPLY_EXTRACTION_GRACE_MS);
    }
  }, [deliverNow, projection, shell, tracked]);

  return null;
}

/**
 * Keeps all pinned Android home screen "Talk to Alstead" widgets AND the
 * paired Wear OS watch (Wear OS Data Layer) in sync with the
 * live project/thread state, and handles incoming watch voice prompts.
 */
export function AmbientVoiceCoordinator() {
  const projects = useProjects();
  const threads = useThreadShells();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const dispatchPrompt = useAmbientDispatch();

  const payload = useMemo(
    () =>
      buildAmbientSyncPayload({
        projects,
        threads,
        environments: connectedEnvironments,
      }),
    [projects, threads, connectedEnvironments],
  );

  const lastSerializedRef = useRef<string>("");
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const [watchedThreads, setWatchedThreads] = useState<ReadonlyArray<WatchedWatchThread>>([]);
  const hasConnectedEnvironment = connectedEnvironments.some(
    (env) => env.connectionState === "connected",
  );

  // 1. Push live project & status snapshot to Android home screen widgets + Wear OS watch.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    // Do not wipe cached widget/watch state with an empty list on cold start before
    // any computer has finished connecting.
    if (
      payload.projects.length === 0 &&
      lastSerializedRef.current === "" &&
      !hasConnectedEnvironment
    ) {
      return;
    }
    const comparable = JSON.stringify(payload.projects);
    if (comparable === lastSerializedRef.current) return;
    lastSerializedRef.current = comparable;
    syncAmbientWidgetAndWatchState(JSON.stringify(payload), resolveAppScheme());
  }, [hasConnectedEnvironment, payload]);

  // 2. Dispatch incoming voice prompts from the paired Wear OS watch.
  const handleWatchPrompt = useCallback(
    async (rawJson: string) => {
      const outcome = await handleIncomingWatchVoicePrompt({
        rawJson,
        projects: payload.projects,
        environments: connectedEnvironments,
        shapeTranscript: async (targetEnvironmentId, transcript) => {
          const prefs = appAtomRegistry.get(mobilePreferencesAtom);
          if (!AsyncResult.isSuccess(prefs) || prefs.value.dictationPromptMode !== true) {
            return transcript;
          }
          const prepared = Option.getOrNull(
            appAtomRegistry.get(
              environmentSession.preparedConnectionValueAtom(targetEnvironmentId),
            ),
          );
          const serverConfig = appAtomRegistry.get(
            serverEnvironment.configValueAtom(targetEnvironmentId),
          );
          if (
            !prepared ||
            !serverConfig ||
            serverConfig.environment.capabilities.voiceTranscription !== true ||
            !resolveSpeechPostProcessingAvailability(serverConfig.settings, serverConfig.providers)
              .ready
          ) {
            return transcript;
          }
          const result = await Runtime.runtime.runPromise(
            postProcessEnvironmentTranscript(
              prepared,
              transcript,
              { text: "", selection: { start: 0, end: 0 } },
              {
                speechCustomWords: [],
                speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
                intent: "prompt",
              },
              () => true,
            ),
          );
          return result.text;
        },
        dispatchPrompt,
        sendAck: sendWatchPromptAck,
      });

      if (!outcome.dispatched || !outcome.prompt || !outcome.target || !outcome.result) {
        return;
      }

      const { prompt, target, preDispatchThreadId, result } = outcome;
      const preExisting = preDispatchThreadId
        ? threads.find(
            (t) => t.environmentId === target.environmentId && t.id === preDispatchThreadId,
          )
        : undefined;

      if (result.ok && result.threadId) {
        const existing =
          preExisting?.id === result.threadId
            ? preExisting
            : threads.find(
                (t) => t.environmentId === result.environmentId && t.id === result.threadId,
              );
        const key = `${result.environmentId}::${result.threadId}`;
        const entry: WatchedWatchThread = {
          key,
          environmentId: result.environmentId,
          threadId: result.threadId,
          clientMessageId: prompt.clientMessageId,
          userMessageId: result.userMessageId ?? null,
          projectTitle: target.projectTitle,
          threadTitle: result.threadTitle || target.projectTitle,
          initialUpdatedAt: existing?.updatedAt ?? "",
          initialRunId: existing?.latestRun?.runId ?? null,
          initialRunWasActive: isActiveRunStatus(existing?.latestRun?.status),
          initialNeedsUser: Boolean(existing?.hasPendingApprovals || existing?.hasPendingUserInput),
          initialAssistantMessageId: existing?.latestRun?.assistantMessageId ?? null,
          initialVisibleMessageUpdatedAt: existing?.latestVisibleMessage?.updatedAt ?? null,
        };
        setWatchedThreads((current) =>
          [...current.filter((item) => item.key !== key), entry].slice(-MAX_WATCHED_THREADS),
        );
      }
    },
    [connectedEnvironments, dispatchPrompt, payload.projects, threads],
  );

  const handleWatchPromptRef = useRef(handleWatchPrompt);
  handleWatchPromptRef.current = handleWatchPrompt;

  // Keep native Data Layer listeners subscribed stably without churning on every
  // thread update.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const unsubscribePrompts = subscribeToWatchPrompts((raw) => {
      void handleWatchPromptRef.current(raw);
    });
    const unsubscribeSync = subscribeToWatchSyncRequests(() => {
      const current = payloadRef.current;
      if (current.projects.length > 0 || lastSerializedRef.current !== "") {
        syncAmbientWidgetAndWatchState(JSON.stringify(current), resolveAppScheme());
      }
    });
    return () => {
      unsubscribePrompts?.();
      unsubscribeSync?.();
    };
  }, []);

  // Drain watch prompts queued while the phone app was cold/backgrounded once
  // projects are available (and whenever returning to the foreground).
  useEffect(() => {
    if (Platform.OS !== "android" || payload.projects.length === 0) return;
    const drain = () => {
      for (const queued of drainPendingWatchPrompts()) {
        void handleWatchPromptRef.current(queued);
      }
    };
    drain();
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        drain();
      }
    });
    return () => sub.remove();
  }, [payload.projects.length]);

  const handleDelivered = useCallback((key: string, clientMessageId: string) => {
    setWatchedThreads((current) =>
      current.filter((item) => !(item.key === key && item.clientMessageId === clientMessageId)),
    );
  }, []);

  if (Platform.OS !== "android" || watchedThreads.length === 0) {
    return null;
  }

  return (
    <>
      {watchedThreads.map((tracked) => (
        <WatchThreadReplyObserver
          key={`${tracked.key}:${tracked.clientMessageId}`}
          tracked={tracked}
          onDelivered={handleDelivered}
        />
      ))}
    </>
  );
}
