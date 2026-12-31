import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { EnvironmentMachineKind } from "./environment.ts";
import { InferenceServerId } from "./inference.ts";
import {
  ActiveLocalModelSelection,
  AvailableLocalModel,
  LoadedLocalModel,
  LocalComputeTelemetrySnapshot,
  NonNegativeNumber,
  TASK_ROUTING_WS_METHODS,
  UnifiedMemoryTelemetry,
} from "./taskRouting.ts";

export const LOCAL_MODELS_LAN_SYNC_WS_METHODS = {
  localModelsIssueLanSyncToken: "localModels.issueLanSyncToken",
  localModelsPullFromPeer: "localModels.pullFromPeer",
  localModelsGetPeerPullStatus: "localModels.getPeerPullStatus",
} as const;

export const ClusterNodeStatus = Schema.Literals(["online", "offline", "degraded"]);
export type ClusterNodeStatus = typeof ClusterNodeStatus.Type;

export const NodeCapacitySnapshot = Schema.Struct({
  telemetry: LocalComputeTelemetrySnapshot,
  activeQueueDepth: NonNegativeInt,
  queuedRequests: NonNegativeInt,
  activeModelResidency: Schema.Array(LoadedLocalModel),
});
export type NodeCapacitySnapshot = typeof NodeCapacitySnapshot.Type;

export const ClusterNodeTelemetry = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  machineKind: Schema.optional(EnvironmentMachineKind),
  status: ClusterNodeStatus,
  lastSeenAt: Schema.NullOr(IsoDateTime),
  memory: UnifiedMemoryTelemetry,
  loadedModels: Schema.Array(LoadedLocalModel),
  availableModels: Schema.Array(AvailableLocalModel),
  activeModel: Schema.NullOr(ActiveLocalModelSelection),
  tokensPerSecond: Schema.NullOr(NonNegativeNumber),
  activeQueueDepth: NonNegativeInt,
  isLocalHost: Schema.Boolean,
});
export type ClusterNodeTelemetry = typeof ClusterNodeTelemetry.Type;

export const ClusterSummarySnapshot = Schema.Struct({
  capturedAt: IsoDateTime,
  onlineCount: NonNegativeInt,
  offlineCount: NonNegativeInt,
  totalUsableMemoryGb: NonNegativeNumber,
  usedMemoryGb: NonNegativeNumber,
  totalAvailableMemoryGb: NonNegativeNumber,
  nodes: Schema.Array(ClusterNodeTelemetry),
});
export type ClusterSummarySnapshot = typeof ClusterSummarySnapshot.Type;

export const ClusterCapacityRouteInput = Schema.Struct({
  prompt: Schema.String,
  hasImageAttachments: Schema.optional(Schema.Boolean),
  preferredModelId: Schema.optional(TrimmedNonEmptyString),
  requiredContextTokens: Schema.optional(NonNegativeInt),
  preferLocal: Schema.optional(Schema.Boolean),
});
export type ClusterCapacityRouteInput = typeof ClusterCapacityRouteInput.Type;

export const ClusterCapacityRouteVerdict = Schema.Literals(["allow", "warn", "downgrade"]);
export type ClusterCapacityRouteVerdict = typeof ClusterCapacityRouteVerdict.Type;

export const ClusterCapacityRouteAlternative = Schema.Struct({
  environmentId: EnvironmentId,
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
  headroomGb: Schema.Number,
  verdict: ClusterCapacityRouteVerdict,
});
export type ClusterCapacityRouteAlternative = typeof ClusterCapacityRouteAlternative.Type;

export const ClusterCapacityRouteDecision = Schema.Struct({
  fits: Schema.Boolean,
  selectedEnvironmentId: Schema.NullOr(EnvironmentId),
  selectedServerId: Schema.optional(InferenceServerId),
  selectedModelId: Schema.optional(TrimmedNonEmptyString),
  reason: Schema.String,
  availableHeadroomGb: Schema.Number,
  estimatedRequiredGb: NonNegativeNumber,
  alternatives: Schema.Array(ClusterCapacityRouteAlternative),
});
export type ClusterCapacityRouteDecision = typeof ClusterCapacityRouteDecision.Type;

export const LanSyncTokenInput = Schema.Struct({
  tag: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type LanSyncTokenInput = typeof LanSyncTokenInput.Type;

export const LanSyncTokenResult = Schema.Struct({
  token: TrimmedNonEmptyString,
  tag: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  manifestPath: TrimmedNonEmptyString,
});
export type LanSyncTokenResult = typeof LanSyncTokenResult.Type;

export const LanModelSyncFile = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  sha256: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
});
export type LanModelSyncFile = typeof LanModelSyncFile.Type;

export const LanModelSyncManifest = Schema.Struct({
  tag: TrimmedNonEmptyString,
  digest: TrimmedNonEmptyString,
  totalBytes: NonNegativeInt,
  files: Schema.Array(LanModelSyncFile),
  sourceEnvironmentId: EnvironmentId,
  sourceLabel: TrimmedNonEmptyString,
});
export type LanModelSyncManifest = typeof LanModelSyncManifest.Type;

export const LanModelSyncPullInput = Schema.Struct({
  sourceBaseUrl: TrimmedNonEmptyString,
  tag: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  transferToken: TrimmedNonEmptyString,
});
export type LanModelSyncPullInput = typeof LanModelSyncPullInput.Type;

export const LanModelSyncPullStatusInput = Schema.Struct({
  tag: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
});
export type LanModelSyncPullStatusInput = typeof LanModelSyncPullStatusInput.Type;

export const LanModelSyncPullStatus = Schema.Literals([
  "queued",
  "transferring",
  "verifying",
  "completed",
  "failed",
]);
export type LanModelSyncPullStatus = typeof LanModelSyncPullStatus.Type;

export const LanModelSyncPullState = Schema.Struct({
  sourceBaseUrl: TrimmedNonEmptyString,
  tag: TrimmedNonEmptyString,
  transferToken: TrimmedNonEmptyString,
  status: LanModelSyncPullStatus,
  bytesTransferred: NonNegativeInt,
  totalBytes: NonNegativeInt,
  error: Schema.optional(Schema.String),
});
export type LanModelSyncPullState = typeof LanModelSyncPullState.Type;

export const LanModelSyncPullList = Schema.Struct({
  pulls: Schema.Array(LanModelSyncPullState),
});
export type LanModelSyncPullList = typeof LanModelSyncPullList.Type;

export class ComputeClusterError extends Schema.TaggedError<ComputeClusterError>()(
  "ComputeClusterError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const WsLocalComputeGetCapacitySnapshotRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot,
  {
    payload: Schema.Struct({}),
    success: NodeCapacitySnapshot,
    error: Schema.Union([ComputeClusterError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalModelsIssueLanSyncTokenRpc = Rpc.make(
  LOCAL_MODELS_LAN_SYNC_WS_METHODS.localModelsIssueLanSyncToken,
  {
    payload: LanSyncTokenInput,
    success: LanSyncTokenResult,
    error: Schema.Union([ComputeClusterError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalModelsPullFromPeerRpc = Rpc.make(
  LOCAL_MODELS_LAN_SYNC_WS_METHODS.localModelsPullFromPeer,
  {
    payload: LanModelSyncPullInput,
    success: LanModelSyncPullState,
    error: Schema.Union([ComputeClusterError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalModelsGetPeerPullStatusRpc = Rpc.make(
  LOCAL_MODELS_LAN_SYNC_WS_METHODS.localModelsGetPeerPullStatus,
  {
    payload: LanModelSyncPullStatusInput,
    success: LanModelSyncPullList,
    error: Schema.Union([ComputeClusterError, EnvironmentAuthorizationError]),
  },
);
