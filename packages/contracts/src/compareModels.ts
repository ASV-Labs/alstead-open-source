import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ThreadEnvMode } from "./environment.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import { NonNegativeNumber } from "./taskRouting.ts";

export const COMPARE_WS_METHODS = {
  compareStart: "compare.start",
  compareSendFollowUp: "compare.sendFollowUp",
  compareSelectWinner: "compare.selectWinner",
  compareGetSession: "compare.getSession",
} as const;

export const CompareTarget = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  driverKind: Schema.optional(ProviderDriverKind),
});
export type CompareTarget = typeof CompareTarget.Type;

export const CompareTurnResponseStatus = Schema.Literals(["streaming", "completed", "error"]);
export type CompareTurnResponseStatus = typeof CompareTurnResponseStatus.Type;

export const CompareTurnResponse = Schema.Struct({
  targetKey: TrimmedNonEmptyString,
  target: CompareTarget,
  threadId: ThreadId,
  status: CompareTurnResponseStatus,
  content: Schema.String,
  latencyMs: Schema.optional(NonNegativeNumber),
  tokensPerSecond: Schema.optional(NonNegativeNumber),
  costUsd: Schema.optional(NonNegativeNumber),
  error: Schema.optional(Schema.String),
});
export type CompareTurnResponse = typeof CompareTurnResponse.Type;

export const CompareRound = Schema.Struct({
  roundId: TrimmedNonEmptyString,
  prompt: Schema.String,
  createdAt: IsoDateTime,
  responses: Schema.Array(CompareTurnResponse),
});
export type CompareRound = typeof CompareRound.Type;

export const CompareSessionState = Schema.Struct({
  compareId: TrimmedNonEmptyString,
  projectId: ProjectId,
  targets: Schema.Array(CompareTarget),
  rounds: Schema.Array(CompareRound),
  winnerTargetKey: Schema.NullOr(TrimmedNonEmptyString),
  collapsedThreadId: Schema.NullOr(ThreadId),
});
export type CompareSessionState = typeof CompareSessionState.Type;

export const CompareStartInput = Schema.Struct({
  projectId: ProjectId,
  prompt: TrimmedNonEmptyString,
  targets: Schema.Array(CompareTarget).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  envMode: Schema.optional(ThreadEnvMode),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type CompareStartInput = typeof CompareStartInput.Type;

export const CompareSendFollowUpInput = Schema.Struct({
  compareId: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
});
export type CompareSendFollowUpInput = typeof CompareSendFollowUpInput.Type;

export const CompareSelectWinnerInput = Schema.Struct({
  compareId: TrimmedNonEmptyString,
  targetKey: TrimmedNonEmptyString,
});
export type CompareSelectWinnerInput = typeof CompareSelectWinnerInput.Type;

export const CompareGetSessionInput = Schema.Struct({
  compareId: TrimmedNonEmptyString,
});
export type CompareGetSessionInput = typeof CompareGetSessionInput.Type;

export class CompareModelsError extends Schema.TaggedError<CompareModelsError>()(
  "CompareModelsError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const WsCompareStartRpc = Rpc.make(COMPARE_WS_METHODS.compareStart, {
  payload: CompareStartInput,
  success: CompareSessionState,
  error: Schema.Union([CompareModelsError, EnvironmentAuthorizationError]),
});

export const WsCompareSendFollowUpRpc = Rpc.make(COMPARE_WS_METHODS.compareSendFollowUp, {
  payload: CompareSendFollowUpInput,
  success: CompareSessionState,
  error: Schema.Union([CompareModelsError, EnvironmentAuthorizationError]),
});

export const WsCompareSelectWinnerRpc = Rpc.make(COMPARE_WS_METHODS.compareSelectWinner, {
  payload: CompareSelectWinnerInput,
  success: CompareSessionState,
  error: Schema.Union([CompareModelsError, EnvironmentAuthorizationError]),
});

export const WsCompareGetSessionRpc = Rpc.make(COMPARE_WS_METHODS.compareGetSession, {
  payload: CompareGetSessionInput,
  success: CompareSessionState,
  error: Schema.Union([CompareModelsError, EnvironmentAuthorizationError]),
});
