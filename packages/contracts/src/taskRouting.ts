import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { InferenceServerId } from "./inference.ts";

/** JEV's four complexity tiers, ordered cheapest to strongest. */
export const JEV_TIERS = ["nano", "fast", "balanced", "frontier"] as const;
export const JevTier = Schema.Literals(JEV_TIERS);
export type JevTier = typeof JevTier.Type;

/**
 * Workshop task lanes for instant local model switching:
 * - `quick`: JEV `nano`/`fast` (greetings, quick Q&A, summaries) -> fast small local model
 * - `code`: JEV `balanced` (coding, debugging, refactoring, diffs) -> specialist coding local model
 * - `deep`: JEV `frontier` (architecture, formal proofs, multi-step systems, or high-stakes tasks) -> deep local model or optional frontier fallback
 * - `vision`: auto-selected when image attachments are present -> vision-capable local model
 */
export const TASK_LANES = ["quick", "code", "deep", "vision"] as const;
export const TaskLane = Schema.Literals(TASK_LANES);
export type TaskLane = typeof TaskLane.Type;

export const TaskRoutingMode = Schema.Literals(["auto-jev", "manual"]);
export type TaskRoutingMode = typeof TaskRoutingMode.Type;

export const TaskRoutingScorerMode = Schema.Literals([
  "heuristic",
  "jev-logprob",
  "manual-override",
  "vision-attachment",
]);
export type TaskRoutingScorerMode = typeof TaskRoutingScorerMode.Type;

/** JEV's six high-stakes domains ("never under-route" floor). */
export const STAKES_CATEGORIES = [
  "medical",
  "safety",
  "legal",
  "financial",
  "security",
  "irreversible",
] as const;
export const StakesCategory = Schema.Literals(STAKES_CATEGORIES);
export type StakesCategory = typeof StakesCategory.Type;

export const TaskRoutingLaneModel = Schema.Struct({
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
});
export type TaskRoutingLaneModel = typeof TaskRoutingLaneModel.Type;

export const TaskRoutingLaneModels = Schema.Struct({
  quick: Schema.optional(TaskRoutingLaneModel),
  code: Schema.optional(TaskRoutingLaneModel),
  deep: Schema.optional(TaskRoutingLaneModel),
  vision: Schema.optional(TaskRoutingLaneModel),
});
export type TaskRoutingLaneModels = typeof TaskRoutingLaneModels.Type;

export const TaskRoutingFrontierFallback = Schema.Struct({
  provider: TrimmedNonEmptyString,
  modelId: TrimmedNonEmptyString,
});
export type TaskRoutingFrontierFallback = typeof TaskRoutingFrontierFallback.Type;

export const UnitInterval = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const NonNegativeNumber = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

export const TaskRoutingPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  mode: TaskRoutingMode,
  useLocalLogprobScorer: Schema.Boolean,
  stakesGuardEnabled: Schema.Boolean,
  laneModels: TaskRoutingLaneModels,
  frontierFallbackModel: Schema.optional(TaskRoutingFrontierFallback),
  confidenceBumpThreshold: UnitInterval,
});
export type TaskRoutingPolicy = typeof TaskRoutingPolicy.Type;

export const DEFAULT_CONFIDENCE_BUMP_THRESHOLD = 0.55;

export const DEFAULT_TASK_ROUTING_POLICY: TaskRoutingPolicy = {
  enabled: true,
  mode: "auto-jev",
  useLocalLogprobScorer: false,
  stakesGuardEnabled: true,
  laneModels: {},
  confidenceBumpThreshold: DEFAULT_CONFIDENCE_BUMP_THRESHOLD,
};

export const TaskRoutingPolicyPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  mode: Schema.optional(TaskRoutingMode),
  useLocalLogprobScorer: Schema.optional(Schema.Boolean),
  stakesGuardEnabled: Schema.optional(Schema.Boolean),
  laneModels: Schema.optional(
    Schema.Struct({
      quick: Schema.optional(Schema.NullOr(TaskRoutingLaneModel)),
      code: Schema.optional(Schema.NullOr(TaskRoutingLaneModel)),
      deep: Schema.optional(Schema.NullOr(TaskRoutingLaneModel)),
      vision: Schema.optional(Schema.NullOr(TaskRoutingLaneModel)),
    }),
  ),
  frontierFallbackModel: Schema.optional(Schema.NullOr(TaskRoutingFrontierFallback)),
  confidenceBumpThreshold: Schema.optional(UnitInterval),
});
export type TaskRoutingPolicyPatch = typeof TaskRoutingPolicyPatch.Type;

/** Immutable per-turn receipt explaining exactly why a model was selected. */
export const RoutingReceipt = Schema.Struct({
  receiptId: TrimmedNonEmptyString,
  timestamp: IsoDateTime,
  requestedMode: TaskRoutingMode,
  decidedLane: TaskLane,
  tier: JevTier,
  selectedModel: TrimmedNonEmptyString,
  selectedEndpoint: TrimmedNonEmptyString,
  selectedServerId: Schema.optional(InferenceServerId),
  isLocal: Schema.Boolean,
  reason: TrimmedNonEmptyString,
  confidence: UnitInterval,
  stakesTriggered: Schema.Boolean,
  stakesCategories: Schema.Array(StakesCategory),
  scorerMode: TaskRoutingScorerMode,
  fallbackNote: Schema.optional(TrimmedNonEmptyString),
  latencyMs: NonNegativeNumber,
  tokensPerSecond: Schema.optional(NonNegativeNumber),
  unifiedRamGb: Schema.optional(NonNegativeNumber),
});
export type RoutingReceipt = typeof RoutingReceipt.Type;

export const TaskRoutingHistoryTurn = Schema.Struct({
  role: Schema.Literals(["user", "assistant", "system"]),
  content: Schema.String,
});
export type TaskRoutingHistoryTurn = typeof TaskRoutingHistoryTurn.Type;

export const RouteTaskInput = Schema.Struct({
  prompt: Schema.String,
  history: Schema.optional(Schema.Array(TaskRoutingHistoryTurn)),
  hasImageAttachments: Schema.optional(Schema.Boolean),
  manualOverride: Schema.optional(TaskRoutingLaneModel),
});
export type RouteTaskInput = typeof RouteTaskInput.Type;

export const RouteTaskResult = Schema.Struct({
  receipt: RoutingReceipt,
});
export type RouteTaskResult = typeof RouteTaskResult.Type;

export const MemoryPressureLevel = Schema.Literals(["normal", "warn", "critical"]);
export type MemoryPressureLevel = typeof MemoryPressureLevel.Type;

export const ComputePlatformKind = Schema.Literals([
  "apple-silicon",
  "nvidia-cuda",
  "intel-mac",
  "cpu-only",
]);
export type ComputePlatformKind = typeof ComputePlatformKind.Type;

export const INTEL_MAC_COMPUTE_ADVISORY =
  "Intel Mac — Cloud & Remote Servers recommended (small ≤7B local models only)" as const;

export const NvidiaGpuTelemetry = Schema.Struct({
  name: TrimmedNonEmptyString,
  vramUsedGb: NonNegativeNumber,
  vramTotalGb: NonNegativeNumber,
  vramAvailableGb: NonNegativeNumber,
  utilizationPercent: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
});
export type NvidiaGpuTelemetry = typeof NvidiaGpuTelemetry.Type;

export const UnifiedMemoryTelemetry = Schema.Struct({
  totalGb: NonNegativeNumber,
  usedGb: NonNegativeNumber,
  availableGb: NonNegativeNumber,
  unifiedMemory: Schema.Boolean,
  chip: Schema.optional(TrimmedNonEmptyString),
  pressure: Schema.optional(MemoryPressureLevel),
  platformKind: Schema.optional(ComputePlatformKind),
  acceleratorLabel: Schema.optional(TrimmedNonEmptyString),
  memoryLabel: Schema.optional(TrimmedNonEmptyString),
  vramUsedGb: Schema.optional(NonNegativeNumber),
  vramTotalGb: Schema.optional(NonNegativeNumber),
  gpuUtilizationPercent: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  gpus: Schema.optional(Schema.Array(NvidiaGpuTelemetry)),
  advisory: Schema.optional(TrimmedNonEmptyString),
});
export type UnifiedMemoryTelemetry = typeof UnifiedMemoryTelemetry.Type;

export const LoadedLocalModel = Schema.Struct({
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
  sizeBytes: Schema.optional(NonNegativeInt),
  sizeVramBytes: Schema.optional(NonNegativeInt),
  expiresAt: Schema.optional(Schema.String),
  engine: Schema.optional(TrimmedNonEmptyString),
});
export type LoadedLocalModel = typeof LoadedLocalModel.Type;

export const AvailableLocalModel = Schema.Struct({
  serverId: InferenceServerId,
  serverName: TrimmedNonEmptyString,
  baseUrl: TrimmedNonEmptyString,
  engine: Schema.optional(TrimmedNonEmptyString),
  modelId: TrimmedNonEmptyString,
  sizeBytes: Schema.optional(NonNegativeInt),
  quantization: Schema.optional(TrimmedNonEmptyString),
  vision: Schema.optional(Schema.Boolean),
});
export type AvailableLocalModel = typeof AvailableLocalModel.Type;

export const ActiveLocalModelSelection = Schema.Struct({
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
  endpoint: TrimmedNonEmptyString,
  engine: Schema.optional(TrimmedNonEmptyString),
  lane: Schema.optional(TaskLane),
});
export type ActiveLocalModelSelection = typeof ActiveLocalModelSelection.Type;

export const LocalComputeTelemetrySnapshot = Schema.Struct({
  capturedAt: IsoDateTime,
  engine: TrimmedNonEmptyString,
  isLocal: Schema.Boolean,
  memory: UnifiedMemoryTelemetry,
  loadedModels: Schema.Array(LoadedLocalModel),
  availableModels: Schema.Array(AvailableLocalModel),
  activeModel: Schema.NullOr(ActiveLocalModelSelection),
  tokensPerSecond: Schema.NullOr(NonNegativeNumber),
  policy: TaskRoutingPolicy,
  latestReceipt: Schema.NullOr(RoutingReceipt),
});
export type LocalComputeTelemetrySnapshot = typeof LocalComputeTelemetrySnapshot.Type;

export const SwitchLocalModelInput = Schema.Struct({
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
  lane: Schema.optional(TaskLane),
});
export type SwitchLocalModelInput = typeof SwitchLocalModelInput.Type;

export const SwitchLocalModelResult = Schema.Struct({
  activeModel: ActiveLocalModelSelection,
  policy: TaskRoutingPolicy,
  receipt: RoutingReceipt,
});
export type SwitchLocalModelResult = typeof SwitchLocalModelResult.Type;

export const UnloadLocalModelInput = Schema.Struct({
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
});
export type UnloadLocalModelInput = typeof UnloadLocalModelInput.Type;

export const UnloadLocalModelResult = Schema.Struct({
  unloaded: Schema.Boolean,
  serverId: InferenceServerId,
  modelId: TrimmedNonEmptyString,
  message: Schema.String,
});
export type UnloadLocalModelResult = typeof UnloadLocalModelResult.Type;

export const BenchmarkLocalModelsMaxModels = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 10 }),
);

export const BenchmarkLocalModelsInput = Schema.Struct({
  serverId: Schema.optional(InferenceServerId),
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Maximum number of models to benchmark sequentially (1..10, default 6). */
  maxModels: Schema.optional(BenchmarkLocalModelsMaxModels),
  /** When true, persists the recommended JEV laneModels automatically. */
  autoApplyLanes: Schema.optional(Schema.Boolean),
});
export type BenchmarkLocalModelsInput = typeof BenchmarkLocalModelsInput.Type;

export const LocalModelBenchmarkStatus = Schema.Literals(["ok", "error", "skipped"]);
export type LocalModelBenchmarkStatus = typeof LocalModelBenchmarkStatus.Type;

export const BENCHMARK_CATEGORIES = [
  "speed",
  "coding",
  "tools",
  "long_doc",
  "everyday",
  "vision",
] as const;
export const BenchmarkCategory = Schema.Literals(BENCHMARK_CATEGORIES);
export type BenchmarkCategory = typeof BenchmarkCategory.Type;

export const BenchmarkScore = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const BenchmarkCategoryResult = Schema.Struct({
  category: BenchmarkCategory,
  status: LocalModelBenchmarkStatus,
  score: Schema.NullOr(BenchmarkScore),
  durationMs: NonNegativeNumber,
  tokensPerSecond: Schema.NullOr(NonNegativeNumber),
  ttftMs: Schema.NullOr(NonNegativeNumber),
  detail: Schema.String,
});
export type BenchmarkCategoryResult = typeof BenchmarkCategoryResult.Type;

export const LocalModelBenchmarkEntry = Schema.Struct({
  serverId: InferenceServerId,
  serverName: TrimmedNonEmptyString,
  modelId: TrimmedNonEmptyString,
  engine: Schema.optional(TrimmedNonEmptyString),
  sizeBytes: Schema.optional(NonNegativeInt),
  quantization: Schema.optional(TrimmedNonEmptyString),
  status: LocalModelBenchmarkStatus,
  ttftMs: Schema.NullOr(NonNegativeNumber),
  tokensPerSecond: Schema.NullOr(NonNegativeNumber),
  totalMs: NonNegativeNumber,
  outputTokens: NonNegativeInt,
  recommendedLane: Schema.NullOr(TaskLane),
  unloadedAfterRun: Schema.Boolean,
  categoryResults: Schema.optional(Schema.Array(BenchmarkCategoryResult)),
  overallScore: Schema.optional(Schema.NullOr(BenchmarkScore)),
  error: Schema.optional(Schema.String),
});
export type LocalModelBenchmarkEntry = typeof LocalModelBenchmarkEntry.Type;

export const BenchmarkRunStatus = Schema.Literals(["running", "stopped", "completed"]);
export type BenchmarkRunStatus = typeof BenchmarkRunStatus.Type;

export const BenchmarkRunState = Schema.Struct({
  runId: TrimmedNonEmptyString,
  computerId: TrimmedNonEmptyString,
  computerLabel: TrimmedNonEmptyString,
  status: BenchmarkRunStatus,
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  categories: Schema.Array(BenchmarkCategory),
  totalModels: NonNegativeInt,
  completedModels: NonNegativeInt,
  entries: Schema.Array(LocalModelBenchmarkEntry),
  recommendedLaneModels: TaskRoutingLaneModels,
});
export type BenchmarkRunState = typeof BenchmarkRunState.Type;

export const StartBenchmarkRunInput = Schema.Struct({
  serverId: Schema.optional(InferenceServerId),
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  maxModels: Schema.optional(BenchmarkLocalModelsMaxModels),
  categories: Schema.optional(Schema.Array(BenchmarkCategory)),
  autoApplyLanes: Schema.optional(Schema.Boolean),
  computerId: Schema.optional(TrimmedNonEmptyString),
  computerLabel: Schema.optional(TrimmedNonEmptyString),
});
export type StartBenchmarkRunInput = typeof StartBenchmarkRunInput.Type;

export const BenchmarkRunIdInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type BenchmarkRunIdInput = typeof BenchmarkRunIdInput.Type;

export const ListBenchmarkHistoryInput = Schema.Struct({
  computerId: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt),
});
export type ListBenchmarkHistoryInput = typeof ListBenchmarkHistoryInput.Type;

export const ListBenchmarkHistoryResult = Schema.Struct({
  runs: Schema.Array(BenchmarkRunState),
});
export type ListBenchmarkHistoryResult = typeof ListBenchmarkHistoryResult.Type;

export const BenchmarkLocalModelsResult = Schema.Struct({
  startedAt: IsoDateTime,
  completedAt: IsoDateTime,
  totalDurationMs: NonNegativeNumber,
  /** Hard $0 guarantee: local model benchmarks only run on credential-free loopback endpoints. */
  costUsd: Schema.Literal(0),
  entries: Schema.Array(LocalModelBenchmarkEntry),
  recommendedLaneModels: TaskRoutingLaneModels,
  appliedPolicy: Schema.optional(TaskRoutingPolicy),
});
export type BenchmarkLocalModelsResult = typeof BenchmarkLocalModelsResult.Type;

export class TaskRoutingError extends Schema.TaggedError<TaskRoutingError>()("TaskRoutingError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export const TASK_ROUTING_WS_METHODS = {
  localComputeGetTelemetry: "localCompute.getTelemetry",
  localComputeGetCapacitySnapshot: "localCompute.getCapacitySnapshot",
  localComputeUpdateRoutingPolicy: "localCompute.updateRoutingPolicy",
  localComputeRouteTask: "localCompute.routeTask",
  localComputeSwitchModel: "localCompute.switchModel",
  localComputeUnloadModel: "localCompute.unloadModel",
  localComputeBenchmarkModels: "localCompute.benchmarkModels",
  localComputeStartBenchmarkRun: "localCompute.startBenchmarkRun",
  localComputeStopBenchmarkRun: "localCompute.stopBenchmarkRun",
  localComputeResumeBenchmarkRun: "localCompute.resumeBenchmarkRun",
  localComputeListBenchmarkHistory: "localCompute.listBenchmarkHistory",
} as const;

const WsLocalComputeGetTelemetryRpc = Rpc.make(TASK_ROUTING_WS_METHODS.localComputeGetTelemetry, {
  payload: Schema.Struct({}),
  success: LocalComputeTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
});

const WsLocalComputeUpdateRoutingPolicyRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy,
  {
    payload: TaskRoutingPolicyPatch,
    success: Schema.Struct({ policy: TaskRoutingPolicy }),
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

const WsLocalComputeRouteTaskRpc = Rpc.make(TASK_ROUTING_WS_METHODS.localComputeRouteTask, {
  payload: RouteTaskInput,
  success: RouteTaskResult,
  error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
});

const WsLocalComputeSwitchModelRpc = Rpc.make(TASK_ROUTING_WS_METHODS.localComputeSwitchModel, {
  payload: SwitchLocalModelInput,
  success: SwitchLocalModelResult,
  error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
});

const WsLocalComputeUnloadModelRpc = Rpc.make(TASK_ROUTING_WS_METHODS.localComputeUnloadModel, {
  payload: UnloadLocalModelInput,
  success: UnloadLocalModelResult,
  error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
});

/**
 * Benchmarks installed loopback local models sequentially (1-at-a-time, $0, auto-unload)
 * and computes optimal JEV task lane assignments. Wired into `WsWorkshopRpcGroup` with
 * `RpcScopeAuthorization` (`orchestration:operate`) and `RpcInstrumentation`.
 */
export const WsLocalComputeBenchmarkModelsRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels,
  {
    payload: BenchmarkLocalModelsInput,
    success: BenchmarkLocalModelsResult,
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalComputeStartBenchmarkRunRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeStartBenchmarkRun,
  {
    payload: StartBenchmarkRunInput,
    success: BenchmarkRunState,
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalComputeStopBenchmarkRunRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeStopBenchmarkRun,
  {
    payload: BenchmarkRunIdInput,
    success: BenchmarkRunState,
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalComputeResumeBenchmarkRunRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeResumeBenchmarkRun,
  {
    payload: BenchmarkRunIdInput,
    success: BenchmarkRunState,
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

export const WsLocalComputeListBenchmarkHistoryRpc = Rpc.make(
  TASK_ROUTING_WS_METHODS.localComputeListBenchmarkHistory,
  {
    payload: ListBenchmarkHistoryInput,
    success: ListBenchmarkHistoryResult,
    error: Schema.Union([TaskRoutingError, EnvironmentAuthorizationError]),
  },
);

/**
 * RPC group for JEV Task-Aware Local Model Routing and Local Compute Telemetry.
 * Kept as a dedicated group merged into `ServerWsRpcGroup` in `apps/server/src/ws.ts`
 * so task-routing endpoints stay modular and independently typed.
 */
export const WsTaskRoutingRpcGroup = RpcGroup.make(
  WsLocalComputeGetTelemetryRpc,
  WsLocalComputeUpdateRoutingPolicyRpc,
  WsLocalComputeRouteTaskRpc,
  WsLocalComputeSwitchModelRpc,
  WsLocalComputeUnloadModelRpc,
);
