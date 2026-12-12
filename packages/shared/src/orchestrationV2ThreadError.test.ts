import {
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveManualContinuation } from "./orchestrationV2ThreadError.ts";

const threadId = ThreadId.make("thread:recovery");
const instanceId = ProviderInstanceId.make("claude");
const providerThreadId = ProviderThreadId.make("provider-thread:recovery");

function at(minute: number) {
  return DateTime.makeUnsafe(`2026-10-12T10:${String(minute).padStart(2, "0")}:00.000Z`);
}

function run(
  id: string,
  ordinal: number,
  status: OrchestrationV2RunStatus,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-opus-5-5" },
    providerThreadId,
    userMessageId: MessageId.make(`message:${id}`),
    rootNodeId: NodeId.make(`root:${id}`),
    activeAttemptId: RunAttemptId.make(`attempt:${id}`),
    status,
    requestedAt: at(ordinal),
    startedAt: status === "queued" ? null : at(ordinal),
    completedAt: status === "queued" || status === "running" ? null : at(ordinal + 1),
    checkpointId: null,
    contextHandoffId: null,
    ...extra,
  };
}

function providerTurn(source: OrchestrationV2Run): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(`provider-turn:${source.id}`),
    providerThreadId,
    nodeId: source.rootNodeId!,
    runAttemptId: source.activeAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "failed",
    startedAt: source.startedAt,
    completedAt: source.completedAt,
  };
}

function baseItem(source: OrchestrationV2Run, id: string, providerTurnId: ProviderTurnId | null) {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: source.id,
    nodeId: source.rootNodeId,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    title: null,
    startedAt: source.startedAt,
    completedAt: source.completedAt,
    updatedAt: source.completedAt ?? at(59),
  };
}

function failureItem(
  source: OrchestrationV2Run,
  failure: Partial<OrchestrationV2ProviderFailure> = {},
): OrchestrationV2TurnItem {
  return {
    ...baseItem(source, `error:${source.id}`, providerTurn(source).id),
    type: "error",
    status: "failed",
    failure: {
      class: "transport_error",
      message: "Connection reset",
      code: null,
      retryable: true,
      ...failure,
    },
  };
}

function assistantItem(source: OrchestrationV2Run): OrchestrationV2TurnItem {
  return {
    ...baseItem(source, `assistant:${source.id}`, providerTurn(source).id),
    type: "assistant_message",
    status: "completed",
    messageId: MessageId.make(`assistant:${source.id}`),
    text: "Working on it",
    streaming: false,
  };
}

describe("resolveManualContinuation", () => {
  it("continues an interrupted run without the new capability", () => {
    const stopped = run("stopped", 1, "interrupted");
    expect(
      resolveManualContinuation({ runs: [stopped], turnItems: [], providerTurns: [] }),
    ).toMatchObject({
      run: { id: stopped.id },
      kind: "continue",
      failure: null,
      requiresFailedRunContinuation: false,
    });
  });

  it("continues a usage-limited run without the new capability", () => {
    const limited = run("limited", 1, "failed");
    expect(
      resolveManualContinuation({
        runs: [limited],
        turnItems: [failureItem(limited, { class: "usage_limit", retryable: null })],
        providerTurns: [],
      }),
    ).toMatchObject({ kind: "continue", requiresFailedRunContinuation: false });
  });

  it("continues a transport failure after the agent produced output", () => {
    const failed = run("failed", 1, "failed");
    expect(
      resolveManualContinuation({
        runs: [failed],
        turnItems: [assistantItem(failed), failureItem(failed)],
        providerTurns: [providerTurn(failed)],
      }),
    ).toMatchObject({
      kind: "continue",
      failure: { class: "transport_error" },
      requiresFailedRunContinuation: true,
    });
  });

  it("resends when the provider session failed before any provider turn", () => {
    const failed = run("failed", 1, "failed", { activeAttemptId: null });
    expect(
      resolveManualContinuation({
        runs: [failed],
        turnItems: [failureItem(failed, { class: "provider_error", retryable: null })],
        providerTurns: [],
      }),
    ).toMatchObject({ kind: "resend", requiresFailedRunContinuation: true });
  });

  it("resends when a provider turn exists but the agent produced nothing", () => {
    const failed = run("failed", 1, "failed");
    expect(
      resolveManualContinuation({
        runs: [failed],
        turnItems: [failureItem(failed)],
        providerTurns: [providerTurn(failed)],
      }),
    ).toMatchObject({ kind: "resend" });
  });

  it.each([
    ["validation_error", { class: "validation_error" as const, retryable: null }],
    ["retryable: false", { class: "provider_error" as const, retryable: false }],
    [
      "workspace preparation",
      {
        class: "unknown" as const,
        retryable: null,
        code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
      },
    ],
  ])("offers nothing for %s", (_, failure) => {
    const failed = run("failed", 1, "failed");
    expect(
      resolveManualContinuation({
        runs: [failed],
        turnItems: [failureItem(failed, failure)],
        providerTurns: [providerTurn(failed)],
      }),
    ).toBeNull();
  });

  it("offers nothing for a failed run with no root failure item", () => {
    const failed = run("failed", 1, "failed");
    const childFailure = { ...failureItem(failed), nodeId: NodeId.make("child") };
    expect(
      resolveManualContinuation({
        runs: [failed],
        turnItems: [childFailure],
        providerTurns: [providerTurn(failed)],
      }),
    ).toBeNull();
  });

  it("only offers the latest executed run", () => {
    const failed = run("failed", 1, "failed");
    const newer = run("newer", 2, "completed");
    expect(
      resolveManualContinuation({
        runs: [failed, newer],
        turnItems: [failureItem(failed)],
        providerTurns: [providerTurn(failed)],
      }),
    ).toBeNull();
  });

  it("ignores runs still waiting in a held queue", () => {
    const failed = run("failed", 1, "failed");
    const held = run("held", 2, "queued", { queueHeld: true });
    expect(
      resolveManualContinuation({
        runs: [failed, held],
        turnItems: [failureItem(failed)],
        providerTurns: [providerTurn(failed)],
      })?.run.id,
    ).toBe(failed.id);
  });

  it("offers nothing for completed or running runs", () => {
    expect(
      resolveManualContinuation({
        runs: [run("done", 1, "completed")],
        turnItems: [],
        providerTurns: [],
      }),
    ).toBeNull();
    expect(
      resolveManualContinuation({
        runs: [run("busy", 1, "running")],
        turnItems: [],
        providerTurns: [],
      }),
    ).toBeNull();
  });
});
