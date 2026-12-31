import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { EnvironmentId, IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { NonNegativeNumber } from "./taskRouting.ts";

export const SWARM_WS_METHODS = {
  swarmRun: "swarm.run",
  swarmCancel: "swarm.cancel",
  swarmGetRun: "swarm.getRun",
  swarmListSaved: "swarm.listSaved",
  swarmSavePreset: "swarm.savePreset",
  swarmDeletePreset: "swarm.deletePreset",
} as const;

export const SwarmPattern = Schema.Literals(["review", "compare"]);
export type SwarmPattern = typeof SwarmPattern.Type;

export const SwarmContextPolicy = Schema.Literals(["isolated", "tools_research"]);
export type SwarmContextPolicy = typeof SwarmContextPolicy.Type;

export const SwarmAgentSlot = Schema.Struct({
  slotId: TrimmedNonEmptyString,
  roleName: TrimmedNonEmptyString,
  instructions: Schema.String,
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export type SwarmAgentSlot = typeof SwarmAgentSlot.Type;

export const SavedSwarmPreset = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  pattern: SwarmPattern,
  contextPolicy: SwarmContextPolicy,
  builtin: Schema.Boolean,
  agents: Schema.Array(SwarmAgentSlot),
  updatedAt: IsoDateTime,
});
export type SavedSwarmPreset = typeof SavedSwarmPreset.Type;

export const SwarmAgentOutputStatus = Schema.Literals([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type SwarmAgentOutputStatus = typeof SwarmAgentOutputStatus.Type;

export const SwarmAgentOutput = Schema.Struct({
  slotId: TrimmedNonEmptyString,
  roleName: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  model: TrimmedNonEmptyString,
  status: SwarmAgentOutputStatus,
  draftText: Schema.String,
  reviewNotes: Schema.optional(Schema.String),
  disagreements: Schema.optional(Schema.Array(Schema.String)),
  latencyMs: Schema.optional(NonNegativeNumber),
  error: Schema.optional(Schema.String),
});
export type SwarmAgentOutput = typeof SwarmAgentOutput.Type;

export const SwarmRunStatus = Schema.Literals([
  "running",
  "reviewing",
  "synthesizing",
  "completed",
  "failed",
  "cancelled",
]);
export type SwarmRunStatus = typeof SwarmRunStatus.Type;

export const SwarmRunRecord = Schema.Struct({
  runId: TrimmedNonEmptyString,
  prompt: Schema.String,
  pattern: SwarmPattern,
  contextPolicy: SwarmContextPolicy,
  status: SwarmRunStatus,
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  agentOutputs: Schema.Array(SwarmAgentOutput),
  synthesizedAnswer: Schema.NullOr(Schema.String),
  unresolvedDisagreements: Schema.Array(Schema.String),
});
export type SwarmRunRecord = typeof SwarmRunRecord.Type;

export const SwarmRunInput = Schema.Struct({
  prompt: TrimmedNonEmptyString,
  pattern: SwarmPattern,
  contextPolicy: SwarmContextPolicy,
  agents: Schema.Array(SwarmAgentSlot).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
  projectId: Schema.optional(ProjectId),
  approvedConsentId: Schema.optional(TrimmedNonEmptyString),
  includeMemoryIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type SwarmRunInput = typeof SwarmRunInput.Type;

export const SwarmRunIdInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type SwarmRunIdInput = typeof SwarmRunIdInput.Type;

export const SwarmListSavedResult = Schema.Struct({
  presets: Schema.Array(SavedSwarmPreset),
});
export type SwarmListSavedResult = typeof SwarmListSavedResult.Type;

export const SwarmSavePresetInput = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  description: Schema.String,
  pattern: SwarmPattern,
  contextPolicy: SwarmContextPolicy,
  agents: Schema.Array(SwarmAgentSlot).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
});
export type SwarmSavePresetInput = typeof SwarmSavePresetInput.Type;

export const SwarmDeletePresetInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type SwarmDeletePresetInput = typeof SwarmDeletePresetInput.Type;

export const SwarmDeletePresetResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  deleted: Schema.Boolean,
});
export type SwarmDeletePresetResult = typeof SwarmDeletePresetResult.Type;

export class SwarmError extends Schema.TaggedError<SwarmError>()("SwarmError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export const WsSwarmRunRpc = Rpc.make(SWARM_WS_METHODS.swarmRun, {
  payload: SwarmRunInput,
  success: SwarmRunRecord,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});

export const WsSwarmCancelRpc = Rpc.make(SWARM_WS_METHODS.swarmCancel, {
  payload: SwarmRunIdInput,
  success: SwarmRunRecord,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});

export const WsSwarmGetRunRpc = Rpc.make(SWARM_WS_METHODS.swarmGetRun, {
  payload: SwarmRunIdInput,
  success: SwarmRunRecord,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});

export const WsSwarmListSavedRpc = Rpc.make(SWARM_WS_METHODS.swarmListSaved, {
  payload: Schema.Struct({}),
  success: SwarmListSavedResult,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});

export const WsSwarmSavePresetRpc = Rpc.make(SWARM_WS_METHODS.swarmSavePreset, {
  payload: SwarmSavePresetInput,
  success: SavedSwarmPreset,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});

export const WsSwarmDeletePresetRpc = Rpc.make(SWARM_WS_METHODS.swarmDeletePreset, {
  payload: SwarmDeletePresetInput,
  success: SwarmDeletePresetResult,
  error: Schema.Union([SwarmError, EnvironmentAuthorizationError]),
});
