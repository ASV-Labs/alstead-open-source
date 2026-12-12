import type {
  ChatAttachment,
  ExecutionEnvironmentCapabilities,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  resolveManualContinuation,
  type ManualContinuationKind,
} from "@t3tools/shared/orchestrationV2ThreadError";

import type { StartThreadTurnInput } from "../operations/commands.ts";
import { humanizeSlug, resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";

export const RECOVERY_CONTINUE_TEXT = "Continue where you left off.";

export type ThreadRecoveryPrimaryAction = "resume" | "retry" | "open_provider_setup";

/** The original message a `resend` recovery sends again. */
export interface ThreadRecoveryResend {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
}

/** What a client may offer to recover the thread's latest run. */
export interface ThreadRecovery {
  readonly runId: RunId;
  readonly runStatus: "interrupted" | "failed";
  readonly kind: ManualContinuationKind;
  readonly failure: OrchestrationV2ProviderFailure | null;
  readonly primaryAction: ThreadRecoveryPrimaryAction;
  readonly providerInstanceId: ProviderInstanceId;
  /** Set exactly when `kind` is `resend`. */
  readonly resend: ThreadRecoveryResend | null;
  readonly requiresFailedRunContinuation: boolean;
}

/**
 * The recovery for a thread, or null when none applies. A resend whose
 * original message is outside the loaded window offers nothing rather than
 * guessing at its content.
 */
export function deriveThreadRecovery(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "turnItems" | "providerTurns" | "messages"
  >,
): ThreadRecovery | null {
  const source = resolveManualContinuation(projection);
  if (source === null) return null;
  const { run, kind, failure } = source;
  let resend: ThreadRecoveryResend | null = null;
  if (kind === "resend") {
    const message = projection.messages.find(
      (candidate) => candidate.id === run.userMessageId && candidate.role === "user",
    );
    if (message === undefined) return null;
    resend = {
      text: message.text,
      attachments: message.attachments,
      ...(message.context === undefined ? {} : { context: message.context }),
    };
  }
  return {
    runId: run.id,
    runStatus: run.status === "interrupted" ? "interrupted" : "failed",
    kind,
    failure,
    primaryAction:
      failure?.class === "permission_error"
        ? "open_provider_setup"
        : kind === "resend"
          ? "retry"
          : "resume",
    providerInstanceId: run.providerInstanceId,
    resend,
    requiresFailedRunContinuation: source.requiresFailedRunContinuation,
  };
}

/**
 * Whether the thread's environment accepts this recovery. Use the thread's own
 * environment capabilities, never the primary environment's.
 */
export function isRecoveryAvailable(
  recovery: ThreadRecovery | null,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "failedRunContinuation"> | undefined,
): recovery is ThreadRecovery {
  return (
    recovery !== null &&
    (!recovery.requiresFailedRunContinuation || capabilities?.failedRunContinuation === true)
  );
}

/** Same recovery as far as any client renders or dispatches it. */
export function threadRecoveryEquals(a: ThreadRecovery | null, b: ThreadRecovery | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.runId === b.runId &&
    a.runStatus === b.runStatus &&
    a.kind === b.kind &&
    a.primaryAction === b.primaryAction &&
    a.providerInstanceId === b.providerInstanceId &&
    a.requiresFailedRunContinuation === b.requiresFailedRunContinuation &&
    a.failure?.class === b.failure?.class &&
    a.failure?.message === b.failure?.message &&
    a.failure?.code === b.failure?.code &&
    a.resend?.text === b.resend?.text &&
    a.resend?.attachments === b.resend?.attachments &&
    a.resend?.context === b.resend?.context
  );
}

/** The `startTurn` input that performs a recovery. Each call needs a fresh message id. */
export function buildRecoveryTurnInput(
  recovery: ThreadRecovery,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly modelSelection?: ModelSelection;
  },
): StartThreadTurnInput {
  const resend = recovery.resend;
  return {
    threadId: input.threadId,
    manualContinuationOfRunId: recovery.runId,
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    message: {
      messageId: input.messageId,
      role: "user",
      text: resend?.text ?? RECOVERY_CONTINUE_TEXT,
      attachments: resend?.attachments ?? [],
      ...(resend?.context === undefined ? {} : { context: resend.context }),
    },
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    dispatchMode: "start",
  };
}

/** The provider name recovery copy uses, from the thread environment's provider snapshots. */
export function threadRecoveryProviderLabel(
  recovery: Pick<ThreadRecovery, "providerInstanceId">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "displayName">>,
): string {
  const provider = providers.find(
    (candidate) => candidate.instanceId === recovery.providerInstanceId,
  );
  return provider === undefined
    ? humanizeSlug(recovery.providerInstanceId)
    : resolveProviderInstanceDisplayName(provider);
}

export interface ThreadRecoveryPresentation {
  /** Banner title; null for interrupted runs, which get no banner. */
  readonly title: string | null;
  /** Label for the resume or retry action. */
  readonly actionLabel: "Resume thread" | "Retry message";
  /** Command palette entry. */
  readonly paletteLabel: string;
  /** Static text shown while the recovery command is in flight. */
  readonly pendingLabel: "Resuming…" | "Retrying…";
}

/** Shared copy so web and mobile describe the same state the same way. */
export function presentThreadRecovery(
  recovery: ThreadRecovery,
  providerLabel: string,
): ThreadRecoveryPresentation {
  const retry = recovery.kind === "resend";
  return {
    title: recoveryTitle(recovery, providerLabel),
    actionLabel: retry ? "Retry message" : "Resume thread",
    paletteLabel:
      recovery.runStatus === "interrupted"
        ? "Resume thread"
        : retry
          ? "Retry failed message"
          : "Resume failed turn",
    pendingLabel: retry ? "Retrying…" : "Resuming…",
  };
}

function recoveryTitle(recovery: ThreadRecovery, providerLabel: string): string | null {
  if (recovery.runStatus === "interrupted") return null;
  switch (recovery.failure?.class) {
    case "transport_error":
      return `Connection to ${providerLabel} was lost`;
    case "provider_error":
      return `${providerLabel} stopped with an error`;
    case "permission_error":
      return `${providerLabel} needs you to sign in again`;
    case "usage_limit":
      return `${providerLabel} usage limit reached`;
    default:
      return "This turn didn't finish";
  }
}

/** Plain-text diagnostics for "Copy details". The failure message is already redacted. */
export function formatThreadRecoveryDetails(
  recovery: ThreadRecovery,
  input: { readonly providerLabel: string; readonly serverVersion: string | null },
): string {
  return [
    `Provider: ${input.providerLabel} (${recovery.providerInstanceId})`,
    `Run: ${recovery.runId}`,
    `Status: ${recovery.runStatus}`,
    ...(recovery.failure === null
      ? []
      : [
          `Class: ${recovery.failure.class}`,
          ...(recovery.failure.code === null ? [] : [`Code: ${recovery.failure.code}`]),
          `Message: ${recovery.failure.message}`,
        ]),
    ...(input.serverVersion === null ? [] : [`Server: ${input.serverVersion}`]),
  ].join("\n");
}
