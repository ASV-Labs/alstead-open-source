import {
  ChatAttachmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type ChatAttachment,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { v2Now, v2Projection } from "./orchestrationV2TestFixtures.ts";
import {
  buildRecoveryTurnInput,
  deriveThreadRecovery,
  formatThreadRecoveryDetails,
  isRecoveryAvailable,
  presentThreadRecovery,
  RECOVERY_CONTINUE_TEXT,
  type ThreadRecovery,
} from "./threadRecovery.ts";

const threadId = v2Projection.thread.id;

function run(status: OrchestrationV2RunStatus): OrchestrationV2Run {
  return {
    id: RunId.make("run:recovery"),
    threadId,
    ordinal: 1,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message:recovery"),
    rootNodeId: NodeId.make("root:recovery"),
    activeAttemptId: RunAttemptId.make("attempt:recovery"),
    status,
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: v2Now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function failureItem(
  source: OrchestrationV2Run,
  failure: Partial<OrchestrationV2ProviderFailure>,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("error:recovery"),
    threadId,
    runId: source.id,
    nodeId: source.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    type: "error",
    status: "failed",
    title: null,
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
    failure: {
      class: "transport_error",
      message: "Connection reset",
      code: "ECONNRESET",
      retryable: true,
      ...failure,
    },
  };
}

const attachment: ChatAttachment = {
  type: "image",
  id: ChatAttachmentId.make("attachment-recovery"),
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 12,
};

function userMessage(source: OrchestrationV2Run): OrchestrationV2ConversationMessage {
  return {
    id: source.userMessageId,
    threadId,
    runId: source.id,
    nodeId: source.rootNodeId,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text: "Fix the failing test",
    attachments: [attachment],
    streaming: false,
    createdAt: v2Now,
    updatedAt: v2Now,
  };
}

function projection(
  source: OrchestrationV2Run,
  extra: Partial<
    Pick<OrchestrationV2ThreadProjection, "turnItems" | "providerTurns" | "messages">
  > = {},
) {
  return {
    runs: [source],
    turnItems: [],
    providerTurns: [],
    messages: [userMessage(source)],
    ...extra,
  };
}

function withAgentOutput(source: OrchestrationV2Run, failure: OrchestrationV2TurnItem) {
  const providerTurnId = ProviderTurnId.make("provider-turn:recovery");
  return projection(source, {
    providerTurns: [
      {
        id: providerTurnId,
        providerThreadId: ProviderThreadId.make("provider-thread:recovery"),
        nodeId: source.rootNodeId!,
        runAttemptId: source.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "failed",
        startedAt: v2Now,
        completedAt: v2Now,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("assistant:recovery"),
        threadId,
        runId: source.id,
        nodeId: source.rootNodeId,
        providerThreadId: null,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "assistant_message",
        status: "completed",
        title: null,
        startedAt: v2Now,
        completedAt: v2Now,
        updatedAt: v2Now,
        messageId: MessageId.make("assistant:recovery"),
        text: "Looking",
        streaming: false,
      },
      failure,
    ],
  });
}

describe("deriveThreadRecovery", () => {
  it("resumes an interrupted run on any server", () => {
    const recovery = deriveThreadRecovery(projection(run("interrupted")));
    expect(recovery).toMatchObject({
      runStatus: "interrupted",
      kind: "continue",
      primaryAction: "resume",
      resend: null,
    });
    expect(isRecoveryAvailable(recovery, undefined)).toBe(true);
  });

  it("gates failed-run recovery on the environment capability", () => {
    const failed = run("failed");
    const recovery = deriveThreadRecovery(
      withAgentOutput(failed, failureItem(failed, { class: "transport_error" })),
    );
    expect(recovery).toMatchObject({ kind: "continue", primaryAction: "resume" });
    expect(isRecoveryAvailable(recovery, undefined)).toBe(false);
    expect(isRecoveryAvailable(recovery, { failedRunContinuation: false })).toBe(false);
    expect(isRecoveryAvailable(recovery, { failedRunContinuation: true })).toBe(true);
  });

  it("keeps usage-limit recovery available on older servers", () => {
    const failed = run("failed");
    const recovery = deriveThreadRecovery(
      projection(failed, {
        turnItems: [failureItem(failed, { class: "usage_limit", retryable: null })],
      }),
    );
    expect(isRecoveryAvailable(recovery, {})).toBe(true);
  });

  it("routes sign-in failures to provider setup", () => {
    const failed = run("failed");
    const recovery = deriveThreadRecovery(
      projection(failed, {
        turnItems: [failureItem(failed, { class: "permission_error", retryable: null })],
      }),
    );
    expect(recovery?.primaryAction).toBe("open_provider_setup");
    expect(recovery?.kind).toBe("resend");
  });

  it("rebuilds the original message for a resend", () => {
    const failed = run("failed");
    const context = { version: 1 as const, records: [] };
    const recovery = deriveThreadRecovery(
      projection(failed, {
        turnItems: [failureItem(failed, { class: "provider_error", retryable: null })],
        messages: [{ ...userMessage(failed), context }],
      }),
    );
    expect(recovery).toMatchObject({
      kind: "resend",
      primaryAction: "retry",
      resend: { text: "Fix the failing test", attachments: [attachment], context },
    });
  });

  it("offers nothing when the resend message is outside the loaded window", () => {
    const failed = run("failed");
    expect(
      deriveThreadRecovery(
        projection(failed, {
          turnItems: [failureItem(failed, { class: "provider_error" })],
          messages: [],
        }),
      ),
    ).toBeNull();
  });
});

describe("buildRecoveryTurnInput", () => {
  const base = {
    threadId,
    messageId: MessageId.make("message:new"),
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };

  it("asks the agent to continue", () => {
    const recovery = deriveThreadRecovery(projection(run("interrupted")))!;
    expect(buildRecoveryTurnInput(recovery, base)).toEqual({
      threadId,
      manualContinuationOfRunId: recovery.runId,
      message: {
        messageId: base.messageId,
        role: "user",
        text: RECOVERY_CONTINUE_TEXT,
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      dispatchMode: "start",
    });
  });

  it("resends the original message with its attachments and model selection", () => {
    const failed = run("failed");
    const recovery = deriveThreadRecovery(
      projection(failed, { turnItems: [failureItem(failed, {})] }),
    )!;
    const modelSelection = v2Projection.thread.modelSelection;
    expect(buildRecoveryTurnInput(recovery, { ...base, modelSelection })).toMatchObject({
      manualContinuationOfRunId: failed.id,
      modelSelection,
      message: { text: "Fix the failing test", attachments: [attachment] },
      dispatchMode: "start",
    });
  });
});

describe("presentThreadRecovery", () => {
  const failedWith = (failure: Partial<OrchestrationV2ProviderFailure>, output = false) => {
    const failed = run("failed");
    const item = failureItem(failed, failure);
    return deriveThreadRecovery(
      output ? withAgentOutput(failed, item) : projection(failed, { turnItems: [item] }),
    ) as ThreadRecovery;
  };

  it.each([
    [{ class: "transport_error" as const }, "Connection to Claude was lost"],
    [{ class: "provider_error" as const }, "Claude stopped with an error"],
    [{ class: "permission_error" as const }, "Claude needs you to sign in again"],
    [{ class: "unknown" as const }, "This turn didn't finish"],
  ])("titles %o", (failure, title) => {
    expect(presentThreadRecovery(failedWith(failure), "Claude").title).toBe(title);
  });

  it("labels resend and continue differently", () => {
    expect(presentThreadRecovery(failedWith({}), "Claude")).toMatchObject({
      actionLabel: "Retry message",
      paletteLabel: "Retry failed message",
    });
    expect(presentThreadRecovery(failedWith({}, true), "Claude")).toMatchObject({
      actionLabel: "Resume thread",
      paletteLabel: "Resume failed turn",
    });
    const interrupted = deriveThreadRecovery(projection(run("interrupted")))!;
    expect(presentThreadRecovery(interrupted, "Claude")).toMatchObject({
      title: null,
      actionLabel: "Resume thread",
    });
  });

  it("formats copyable details", () => {
    expect(
      formatThreadRecoveryDetails(failedWith({}), {
        providerLabel: "Claude",
        serverVersion: "0.0.46",
      }),
    ).toBe(
      [
        `Provider: Claude (${v2Projection.thread.providerInstanceId})`,
        "Run: run:recovery",
        "Status: failed",
        "Class: transport_error",
        "Code: ECONNRESET",
        "Message: Connection reset",
        "Server: 0.0.46",
      ].join("\n"),
    );
  });
});
