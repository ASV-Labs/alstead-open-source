import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { InferenceServerId } from "./inference.ts";

export const PERSISTENT_WS_METHODS = {
  persistentListSessions: "persistent.listSessions",
  persistentGetSession: "persistent.getSession",
  persistentReadArtifact: "persistent.readArtifact",
  persistentCreateSession: "persistent.createSession",
  persistentPauseSession: "persistent.pauseSession",
  persistentResumeSession: "persistent.resumeSession",
  persistentCancelSession: "persistent.cancelSession",
  persistentSteerSession: "persistent.steerSession",
  persistentExtendDeadline: "persistent.extendDeadline",
  persistentGetCapabilities: "persistent.getCapabilities",
  persistentLaunchOvernight: "persistent.launchOvernight",
} as const;

export const OvernightRunPreset = Schema.Literals([
  "code_cleanup",
  "bug_hunt",
  "feature_build",
  "research_report",
]);
export type OvernightRunPreset = typeof OvernightRunPreset.Type;

export const PersistentSafeRuntimeMode = Schema.Literals(["approval-required", "auto"]);
export type PersistentSafeRuntimeMode = typeof PersistentSafeRuntimeMode.Type;

/** General-purpose task categories supported by Persistent Mode. */
export const PersistentTaskKind = Schema.Literals(["general", "research", "development"]);
export type PersistentTaskKind = typeof PersistentTaskKind.Type;

/**
 * Finite modes ship in Phase 1A (`until_complete`, `time_boxed`).
 * Recurring and continuous are reserved extension values for Phase 3.
 */
export const PersistentTimeMode = Schema.Literals([
  "until_complete",
  "time_boxed",
  "recurring",
  "continuous",
]);
export type PersistentTimeMode = typeof PersistentTimeMode.Type;

/**
 * Explicit local execution policy:
 * - `offline`: Authorized local inference only; no internet retrieval, no external AI calls.
 * - `local_with_web`: Authorized local inference + authorized web retrieval; no external AI calls.
 * - `hybrid_external`: Local execution + explicitly authorized bounded external consultation (Phase 2).
 */
export const PersistentExecutionPolicy = Schema.Literals([
  "offline",
  "local_with_web",
  "hybrid_external",
]);
export type PersistentExecutionPolicy = typeof PersistentExecutionPolicy.Type;

/**
 * Provider-neutral execution strategy interface.
 * Phase 1A ships `harness`; provider-native persistence is an optional future extension.
 */
export const PersistentExecutionStrategy = Schema.Literals(["harness", "provider_native"]);
export type PersistentExecutionStrategy = typeof PersistentExecutionStrategy.Type;

/**
 * Certified execution harness identifiers.
 * Only harnesses marked `certified: true` in the capability matrix may execute under strict policies.
 */
export const PersistentHarnessId = Schema.Literals([
  "local_gateway",
  "opencode",
  "codex",
  "claude",
  "pi",
  "acp",
]);
export type PersistentHarnessId = typeof PersistentHarnessId.Type;

export const PersistentHarnessCapability = Schema.Struct({
  harnessId: PersistentHarnessId,
  certified: Schema.Boolean,
  supportedPolicies: Schema.Array(PersistentExecutionPolicy),
  enforcesToolConfinement: Schema.Boolean,
  enforcesActiveDeadlineAbort: Schema.Boolean,
  enforcesLocalOnlyInference: Schema.Boolean,
  supportsCrashRecovery: Schema.Boolean,
  notes: Schema.String,
});
export type PersistentHarnessCapability = typeof PersistentHarnessCapability.Type;

export const PersistentSessionStatus = Schema.Literals([
  "created",
  "active",
  "verifying",
  "wrapping_up",
  "paused_by_user",
  "paused_waiting_approval",
  "paused_resource_pressure",
  "paused_provider_unavailable",
  "paused_network_unavailable",
  "paused_stalled",
  "completed",
  "deadline_exceeded",
  "budget_exceeded",
  "failed",
  "cancelled",
]);
export type PersistentSessionStatus = typeof PersistentSessionStatus.Type;

/**
 * Exact deadline accounting rule across pauses, sleep, outages, and verification:
 * - `wall_clock`: Deadline is fixed UTC (`startedAt + maxRuntimeMs`). Pauses, sleep, outages, and
 *   verification count toward the wall-clock cutoff (best for "deliver by 06:00").
 * - `active_runtime`: Explicit user pauses and provider/network outages extend `deadlineAt` by the
 *   paused duration when resuming; active inference + verification count against the budget.
 */
export const PersistentDeadlineAccounting = Schema.Literals(["wall_clock", "active_runtime"]);
export type PersistentDeadlineAccounting = typeof PersistentDeadlineAccounting.Type;

export const PersistentResumeOnBootPolicy = Schema.Literals(["auto", "prompt", "never"]);
export type PersistentResumeOnBootPolicy = typeof PersistentResumeOnBootPolicy.Type;

/** Distinct evidence states separating citation integrity from factual support. */
export const PersistentEvidenceState = Schema.Literals([
  "unverified",
  "source_registered",
  "evidence_matched",
  "supported",
  "corroborated",
  "disputed",
  "inconclusive",
]);
export type PersistentEvidenceState = typeof PersistentEvidenceState.Type;

export const PersistentSourceCredibility = Schema.Literals([
  "primary",
  "secondary",
  "tertiary",
  "unverified",
  "unrated",
]);
export type PersistentSourceCredibility = typeof PersistentSourceCredibility.Type;

export const PersistentSourceAvailability = Schema.Literals([
  "available",
  "unavailable",
  "restricted",
  "paywalled",
  "duplicate",
]);
export type PersistentSourceAvailability = typeof PersistentSourceAvailability.Type;

export const PersistentVerifierKind = Schema.Literals([
  "artifact",
  "evidence",
  "shell",
  "rubric",
  "composite",
  "human_approval",
]);
export type PersistentVerifierKind = typeof PersistentVerifierKind.Type;

export const PersistentEvaluatorIndependence = Schema.Literals([
  "deterministic",
  "independent_local_model",
  "independent_external_model",
  "same_model_isolated",
]);
export type PersistentEvaluatorIndependence = typeof PersistentEvaluatorIndependence.Type;

export const PersistentFindingLifecycleStatus = Schema.Literals([
  "active",
  "superseded",
  "retracted",
  "disputed",
  "resolved",
]);
export type PersistentFindingLifecycleStatus = typeof PersistentFindingLifecycleStatus.Type;

export const PersistentDeliverableSpec = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  requiredHeadings: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  minBytes: Schema.optional(NonNegativeInt),
  mustBeValidJson: Schema.optional(Schema.Boolean),
  jsonRequiredKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  requiredSubstrings: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  forbiddenSubstrings: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type PersistentDeliverableSpec = typeof PersistentDeliverableSpec.Type;

export const PersistentExecutionMode = Schema.Literals([
  "solo",
  "same_model_isolated",
  "independent_evaluator",
  "hybrid_external",
]);
export type PersistentExecutionMode = typeof PersistentExecutionMode.Type;

export const PersistentOperatingProfile = Schema.Literals([
  "background",
  "balanced",
  "performance",
  "overnight",
  "experimental",
]);
export type PersistentOperatingProfile = typeof PersistentOperatingProfile.Type;

export const PersistentModelArchitectureKind = Schema.Literals(["dense", "moe", "unknown"]);
export type PersistentModelArchitectureKind = typeof PersistentModelArchitectureKind.Type;

export const PersistentModelCharacterization = Schema.Struct({
  modelId: TrimmedNonEmptyString,
  digest: Schema.optional(Schema.NullOr(Schema.String)),
  runtimeEngine: Schema.Literals(["ollama", "llama.cpp", "vllm", "openai_compatible", "unknown"]),
  deploymentKind: Schema.Literals(["native", "containerized", "remote", "unknown"]),
  family: Schema.NullOr(Schema.String),
  architectureKind: PersistentModelArchitectureKind,
  totalParameters: Schema.NullOr(Schema.String),
  activeParameters: Schema.NullOr(Schema.String),
  derivedTensorParamCount: Schema.optional(Schema.NullOr(NonNegativeInt)),
  pleParamCount: Schema.optional(Schema.NullOr(NonNegativeInt)),
  backboneParamCount: Schema.optional(Schema.NullOr(NonNegativeInt)),
  expertCount: Schema.NullOr(NonNegativeInt),
  activeExpertCount: Schema.NullOr(NonNegativeInt),
  quantization: Schema.NullOr(Schema.String),
  quantBreakdown: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Number))),
  weightMemoryBytes: Schema.NullOr(NonNegativeInt),
  loadedMemoryBytes: Schema.NullOr(NonNegativeInt),
  loadedVramBytes: Schema.NullOr(NonNegativeInt),
  advertisedContextWindow: Schema.NullOr(PositiveInt),
  modelfileNumCtx: Schema.optional(Schema.NullOr(PositiveInt)),
  servedContextWindow: Schema.NullOr(PositiveInt),
  estimatedKvCacheAtServedCtxBytes: Schema.NullOr(NonNegativeInt),
  sizeClass: Schema.Literals([
    "under_15b",
    "15b_to_40b",
    "40b_to_90b",
    "90b_to_130b",
    "over_130b",
    "unknown",
  ]),
});
export type PersistentModelCharacterization = typeof PersistentModelCharacterization.Type;

export const PersistentHostMemoryBreakdown = Schema.Struct({
  osFreeBytes: NonNegativeInt,
  activeBytes: Schema.NullOr(NonNegativeInt),
  inactiveBytes: Schema.NullOr(NonNegativeInt),
  speculativeBytes: Schema.NullOr(NonNegativeInt),
  purgeableBytes: Schema.NullOr(NonNegativeInt),
  wiredBytes: Schema.NullOr(NonNegativeInt),
  compressedBytes: Schema.NullOr(NonNegativeInt),
  fileBackedBytes: Schema.NullOr(NonNegativeInt),
  anonymousAppBytes: Schema.NullOr(NonNegativeInt),
  reclaimableBytes: Schema.NullOr(NonNegativeInt),
  usableAvailableBytes: NonNegativeInt,
  nonReclaimableUsedBytes: NonNegativeInt,
  macMemoryPressureFreePercent: Schema.NullOr(NonNegativeInt),
  accountingMethod: Schema.String,
});
export type PersistentHostMemoryBreakdown = typeof PersistentHostMemoryBreakdown.Type;

export const PersistentHostHardwareProfile = Schema.Struct({
  discoveredAt: IsoDateTime,
  platform: Schema.String,
  arch: Schema.String,
  osRelease: Schema.String,
  cpuModel: Schema.String,
  cpuLogicalCores: NonNegativeInt,
  installedMemoryBytes: NonNegativeInt,
  availableMemoryBytes: Schema.NullOr(NonNegativeInt),
  memoryBreakdown: Schema.optional(Schema.NullOr(PersistentHostMemoryBreakdown)),
  swapUsedBytes: Schema.NullOr(NonNegativeInt),
  gpuModel: Schema.NullOr(Schema.String),
  gpuCores: Schema.NullOr(NonNegativeInt),
  metalSupported: Schema.NullOr(Schema.Boolean),
  detectedRuntimes: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      binaryPath: Schema.NullOr(Schema.String),
      deploymentKind: Schema.Literals(["native", "containerized", "unknown"]),
      running: Schema.Boolean,
      endpoint: Schema.NullOr(Schema.String),
    }),
  ),
  loadedModelsCommitments: Schema.Array(
    Schema.Struct({
      runtime: Schema.String,
      modelId: Schema.String,
      memoryBytes: Schema.NullOr(NonNegativeInt),
      vramBytes: Schema.NullOr(NonNegativeInt),
      servedContextWindow: Schema.NullOr(PositiveInt),
    }),
  ),
  installedModels: Schema.Array(PersistentModelCharacterization),
});
export type PersistentHostHardwareProfile = typeof PersistentHostHardwareProfile.Type;

export const PersistentContextPolicy = Schema.Struct({
  enableContextManagement: Schema.Boolean,
  compactionTriggerRatio: Schema.Number.check(Schema.isBetween({ minimum: 0.25, maximum: 0.95 })),
  rotationTriggerRatio: Schema.Number.check(Schema.isBetween({ minimum: 0.4, maximum: 0.98 })),
  maxWorkingMemoryTokens: PositiveInt,
  maxToolResultChars: PositiveInt,
  keepRecentToolSteps: NonNegativeInt,
});
export type PersistentContextPolicy = typeof PersistentContextPolicy.Type;

export const PersistentRubricCriterion = Schema.Struct({
  name: TrimmedNonEmptyString,
  weight: Schema.Number.check(Schema.isBetween({ minimum: 0.01, maximum: 100 })),
  description: Schema.String,
});
export type PersistentRubricCriterion = typeof PersistentRubricCriterion.Type;

export const PersistentContextTelemetry = Schema.Struct({
  systemPromptTokensEst: NonNegativeInt,
  toolDefinitionTokensEst: NonNegativeInt,
  workingMemoryTokensEst: NonNegativeInt,
  retrievedContextTokensEst: NonNegativeInt,
  conversationHistoryTokensEst: NonNegativeInt,
  repeatedInputTokensEst: NonNegativeInt,
  cachedPromptTokens: Schema.NullOr(NonNegativeInt),
  measuredInputTokens: NonNegativeInt,
  measuredOutputTokens: NonNegativeInt,
  peakTurnInputTokensEst: NonNegativeInt,
  servedContextWindow: Schema.NullOr(PositiveInt),
  advertisedContextWindow: Schema.NullOr(PositiveInt),
  contextUtilizationRatio: Schema.NullOr(Schema.Number),
  compactionsCount: NonNegativeInt,
  rotationsCount: NonNegativeInt,
  workingMemoryTruncated: Schema.Boolean,
  prefillDurationMs: NonNegativeInt,
  generationDurationMs: NonNegativeInt,
  ttftMs: Schema.NullOr(NonNegativeInt),
  decodeTokensPerSec: Schema.NullOr(Schema.Number),
  llmCallsCount: NonNegativeInt,
});
export type PersistentContextTelemetry = typeof PersistentContextTelemetry.Type;

export const PersistentHardwareTelemetry = Schema.Struct({
  capturedAt: IsoDateTime,
  runtimeEngine: Schema.Literals(["ollama", "llama.cpp", "vllm", "openai_compatible", "unknown"]),
  workshopProcessRssBytes: NonNegativeInt,
  inferenceRuntimeMemoryBytes: Schema.NullOr(NonNegativeInt),
  loadedModelMemoryBytes: Schema.NullOr(NonNegativeInt),
  loadedModelVramBytes: Schema.NullOr(NonNegativeInt),
  kvCacheEstimatedBytes: Schema.NullOr(NonNegativeInt),
  systemMemoryPressure: Schema.Literals(["normal", "warn", "critical", "unknown"]),
  swapUsedBytes: Schema.NullOr(NonNegativeInt),
  thermalState: Schema.Literals(["nominal", "fair", "serious", "critical", "unknown"]),
  batteryOnBattery: Schema.NullOr(Schema.Boolean),
  batteryPercent: Schema.NullOr(Schema.Number),
  modelLoadEventsObserved: NonNegativeInt,
});
export type PersistentHardwareTelemetry = typeof PersistentHardwareTelemetry.Type;

export const PersistentVerificationFeedbackMode = Schema.Literals(["diagnostic", "prescriptive"]);
export type PersistentVerificationFeedbackMode = typeof PersistentVerificationFeedbackMode.Type;

export const PersistentShellCheckSpec = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  kind: Schema.Literals(["build", "typecheck", "lint", "test", "acceptance"]),
  command: TrimmedNonEmptyString,
  timeoutMs: Schema.optional(PositiveInt),
  isProtectedAcceptance: Schema.optional(Schema.Boolean),
  cwdRelative: Schema.optional(Schema.String),
});
export type PersistentShellCheckSpec = typeof PersistentShellCheckSpec.Type;

export const PersistentDevelopmentConfig = Schema.Struct({
  sourceRepoPath: TrimmedNonEmptyString,
  baseRef: TrimmedNonEmptyString,
  worktreePath: TrimmedNonEmptyString,
  worktreeBranch: TrimmedNonEmptyString,
  protectedPaths: Schema.Array(TrimmedNonEmptyString),
  protectedBaselineHashes: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  shellChecks: Schema.Array(PersistentShellCheckSpec),
  allowTestFileEdits: Schema.optional(Schema.Boolean),
  autoCheckpointCommits: Schema.optional(Schema.Boolean),
});
export type PersistentDevelopmentConfig = typeof PersistentDevelopmentConfig.Type;

export const PersistentVerificationDimensions = Schema.Struct({
  artifactCompliance: Schema.Struct({
    passed: Schema.Boolean,
    score: Schema.NullOr(Schema.Number),
    failuresCount: NonNegativeInt,
    breakdown: Schema.String,
  }),
  shellVerification: Schema.optional(
    Schema.Struct({
      applicable: Schema.Boolean,
      passed: Schema.NullOr(Schema.Boolean),
      score: Schema.NullOr(Schema.Number),
      checksPassed: NonNegativeInt,
      checksTotal: NonNegativeInt,
      regressionsDetected: NonNegativeInt,
      tamperingDetected: Schema.Boolean,
      breakdown: Schema.String,
    }),
  ),
  evidenceSupport: Schema.Struct({
    applicable: Schema.Boolean,
    passed: Schema.NullOr(Schema.Boolean),
    score: Schema.NullOr(Schema.Number),
    supportedCount: NonNegativeInt,
    evaluatedCount: NonNegativeInt,
    disputedCount: NonNegativeInt,
    inconclusiveCount: NonNegativeInt,
    breakdown: Schema.String,
  }),
  objectiveCoverage: Schema.Struct({
    criteriaTotal: NonNegativeInt,
    tasksCompleted: NonNegativeInt,
    tasksTotal: NonNegativeInt,
    questionsAnswered: NonNegativeInt,
    questionsTotal: NonNegativeInt,
  }),
  rubricEvaluation: Schema.Struct({
    applicable: Schema.Boolean,
    passed: Schema.NullOr(Schema.Boolean),
    score: Schema.NullOr(Schema.Number),
    threshold: Schema.NullOr(Schema.Number),
    evaluatorModel: Schema.NullOr(Schema.String),
    independence: Schema.NullOr(PersistentEvaluatorIndependence),
    criterionScores: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        weight: Schema.Number,
        score: Schema.Number,
        rationale: Schema.String,
      }),
    ),
    breakdown: Schema.String,
  }),
  hardFailures: Schema.Array(Schema.String),
  completionEligible: Schema.Boolean,
  terminationReason: Schema.NullOr(Schema.String),
  secondaryAggregateScore: Schema.NullOr(Schema.Number),
});
export type PersistentVerificationDimensions = typeof PersistentVerificationDimensions.Type;

export const PersistentVerificationPolicy = Schema.Struct({
  enableArtifactVerifier: Schema.Boolean,
  enableEvidenceVerifier: Schema.Boolean,
  enableShellVerifier: Schema.Boolean,
  enableRubricVerifier: Schema.Boolean,
  feedbackMode: Schema.optional(PersistentVerificationFeedbackMode),
  requiredDeliverables: Schema.Array(PersistentDeliverableSpec),
  shellCommand: Schema.optional(TrimmedNonEmptyString),
  shellTimeoutMs: Schema.optional(PositiveInt),
  rubricPassThreshold: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  rubricCriteria: Schema.optional(Schema.Array(PersistentRubricCriterion)),
  minDistinctSources: Schema.optional(NonNegativeInt),
  minDistinctDomains: Schema.optional(NonNegativeInt),
  requireContradictionCheck: Schema.optional(Schema.Boolean),
  requireEvaluatorForCriticalClaims: Schema.optional(Schema.Boolean),
});
export type PersistentVerificationPolicy = typeof PersistentVerificationPolicy.Type;

export const PersistentPermissions = Schema.Struct({
  allowInternetResearch: Schema.Boolean,
  allowExternalInference: Schema.Boolean,
  approvedInputPaths: Schema.Array(TrimmedNonEmptyString),
  allowWorkspaceRead: Schema.Boolean,
  allowWorkspaceWrite: Schema.Boolean,
});
export type PersistentPermissions = typeof PersistentPermissions.Type;

export const PersistentResourceBudget = Schema.Struct({
  maxRuntimeMs: PositiveInt,
  maxIterationDurationMs: PositiveInt,
  maxIterations: PositiveInt,
  maxIterationNoProgressStreak: PositiveInt,
  maxObjectiveStagnationStreak: PositiveInt,
  deadlineAccounting: PersistentDeadlineAccounting,
  pauseOnLowBattery: Schema.Boolean,
  lowBatteryPercent: Schema.Number.check(Schema.isBetween({ minimum: 5, maximum: 50 })),
  thermalProtection: Schema.Boolean,
  operatingProfile: Schema.optional(PersistentOperatingProfile),
  resumeOnBoot: PersistentResumeOnBootPolicy,
  searchCostCapMicros: NonNegativeInt,
  externalInferenceBudgetMicros: NonNegativeInt,
  maxExternalConsultations: NonNegativeInt,
  maxStoredSourceBytes: PositiveInt,
  maxPassagesPerSource: PositiveInt,
  maxTotalTokens: Schema.optional(PositiveInt),
  runtimeMode: Schema.optional(PersistentSafeRuntimeMode),
});
export type PersistentResourceBudget = typeof PersistentResourceBudget.Type;

export const PersistentSteeredConstraint = Schema.Struct({
  id: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  addedAt: IsoDateTime,
  iteration: NonNegativeInt,
});
export type PersistentSteeredConstraint = typeof PersistentSteeredConstraint.Type;

export const PersistentSessionConfig = Schema.Struct({
  strategy: PersistentExecutionStrategy,
  harnessId: PersistentHarnessId,
  executionMode: Schema.optional(PersistentExecutionMode),
  approvedEndpointUrl: TrimmedNonEmptyString,
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
  evaluatorServerId: Schema.optional(InferenceServerId),
  evaluatorModel: Schema.optional(TrimmedNonEmptyString),
  retrievalProvider: Schema.Literals(["duckduckgo_html", "searxng", "mock"]),
  retrievalEndpointUrl: Schema.optional(TrimmedNonEmptyString),
  permissions: PersistentPermissions,
  verification: PersistentVerificationPolicy,
  contextPolicy: Schema.optional(PersistentContextPolicy),
  development: Schema.optional(PersistentDevelopmentConfig),
  budget: PersistentResourceBudget,
});
export type PersistentSessionConfig = typeof PersistentSessionConfig.Type;

export const PersistentQuestionItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  ordinal: NonNegativeInt,
  question: TrimmedNonEmptyString,
  status: Schema.Literals(["open", "partially_answered", "answered", "blocked", "unanswerable"]),
  priority: Schema.Literals(["critical", "high", "normal"]),
  answerSummary: Schema.NullOr(Schema.String),
  supportingFindingIds: Schema.Array(TrimmedNonEmptyString),
  updatedIteration: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type PersistentQuestionItem = typeof PersistentQuestionItem.Type;

export const PersistentSourceRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  sourceKey: TrimmedNonEmptyString,
  url: Schema.NullOr(Schema.String),
  canonicalUrl: Schema.NullOr(Schema.String),
  title: Schema.String,
  sourceType: Schema.Literals(["web", "search_result", "local_file", "document", "api"]),
  domain: Schema.NullOr(Schema.String),
  publishedAt: Schema.NullOr(Schema.String),
  httpStatus: Schema.NullOr(NonNegativeInt),
  availability: PersistentSourceAvailability,
  credibilityTier: PersistentSourceCredibility,
  contentSha256: Schema.NullOr(Schema.String),
  contentBytes: NonNegativeInt,
  duplicateOfSourceKey: Schema.NullOr(Schema.String),
  injectionFlagged: Schema.Boolean,
  retrievalCostMicros: NonNegativeInt,
  retrievedAt: IsoDateTime,
});
export type PersistentSourceRecord = typeof PersistentSourceRecord.Type;

export const PersistentPassageRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  sourceKey: TrimmedNonEmptyString,
  passageIndex: NonNegativeInt,
  sectionHeading: Schema.NullOr(Schema.String),
  text: Schema.String,
  charStart: NonNegativeInt,
  charEnd: NonNegativeInt,
  relevanceScore: Schema.Number,
  injectionFlagged: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type PersistentPassageRecord = typeof PersistentPassageRecord.Type;

export const PersistentFindingRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  canonicalId: Schema.optional(TrimmedNonEmptyString),
  revisionNumber: Schema.optional(PositiveInt),
  isCurrent: Schema.optional(Schema.Boolean),
  lifecycleStatus: Schema.optional(PersistentFindingLifecycleStatus),
  parentRevisionId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  supersededById: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  sessionId: TrimmedNonEmptyString,
  kind: Schema.Literals([
    "finding",
    "inference",
    "assumption",
    "contradiction",
    "rejected_hypothesis",
    "unavailable_info",
  ]),
  criticality: Schema.Literals(["critical", "normal"]),
  evidenceState: PersistentEvidenceState,
  statement: Schema.String,
  questionIds: Schema.Array(TrimmedNonEmptyString),
  supportingSourceKeys: Schema.Array(TrimmedNonEmptyString),
  supportingPassageIds: Schema.Array(TrimmedNonEmptyString),
  contradictingSourceKeys: Schema.Array(TrimmedNonEmptyString),
  evaluatorNote: Schema.NullOr(Schema.String),
  evaluatedBy: Schema.NullOr(Schema.String),
  evaluatedAt: Schema.NullOr(IsoDateTime),
  retired: Schema.optional(Schema.Boolean),
  retiredReason: Schema.optional(Schema.NullOr(Schema.String)),
  createdIteration: NonNegativeInt,
  updatedIteration: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type PersistentFindingRecord = typeof PersistentFindingRecord.Type;

export const PersistentTaskRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  ordinal: NonNegativeInt,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: Schema.Literals(["pending", "in_progress", "completed", "blocked", "skipped"]),
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  outcomeSummary: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type PersistentTaskRecord = typeof PersistentTaskRecord.Type;

export const PersistentProgressDelta = Schema.Struct({
  activityOccurred: Schema.Boolean,
  evidenceAcquired: Schema.Boolean,
  objectiveAdvanced: Schema.Boolean,
  newRelevantSources: NonNegativeInt,
  newRelevantPassages: NonNegativeInt,
  claimsSupported: NonNegativeInt,
  questionsAnswered: NonNegativeInt,
  contradictionsInvestigated: NonNegativeInt,
  hypothesesRejected: NonNegativeInt,
  deliverablesUpdated: NonNegativeInt,
  verificationScoreDelta: Schema.Number,
  reasons: Schema.Array(Schema.String),
});
export type PersistentProgressDelta = typeof PersistentProgressDelta.Type;

export const PersistentIterationRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  iterationNumber: PositiveInt,
  workerId: Schema.NullOr(Schema.String),
  leaseEpoch: NonNegativeInt,
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
  pacingPhase: Schema.Literals(["explore", "converge", "wrap_up"]),
  endReason: Schema.NullOr(Schema.String),
  progressDelta: Schema.NullOr(PersistentProgressDelta),
  actionFingerprint: Schema.NullOr(Schema.String),
  toolCallsCount: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  inferenceDurationMs: Schema.optional(NonNegativeInt),
  toolDurationMs: Schema.optional(NonNegativeInt),
  retrievalDurationMs: Schema.optional(NonNegativeInt),
  verificationDurationMs: Schema.optional(NonNegativeInt),
  peakRssBytes: Schema.optional(NonNegativeInt),
  contextTelemetry: Schema.optional(Schema.NullOr(PersistentContextTelemetry)),
  hardwareTelemetry: Schema.optional(Schema.NullOr(PersistentHardwareTelemetry)),
  checkpointId: Schema.NullOr(Schema.String),
  verificationId: Schema.NullOr(Schema.String),
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type PersistentIterationRecord = typeof PersistentIterationRecord.Type;

export const PersistentVerifierFailure = Schema.Struct({
  code: TrimmedNonEmptyString,
  hardFail: Schema.Boolean,
  criterion: Schema.optional(Schema.String),
  claimId: Schema.optional(Schema.String),
  message: Schema.String,
  remediation: Schema.String,
});
export type PersistentVerifierFailure = typeof PersistentVerifierFailure.Type;

export const PersistentVerifierResult = Schema.Struct({
  verifierKind: PersistentVerifierKind,
  passed: Schema.Boolean,
  score: Schema.optional(Schema.Number),
  threshold: Schema.optional(Schema.Number),
  scoreBreakdown: Schema.optional(Schema.String),
  independence: PersistentEvaluatorIndependence,
  evaluatorModel: Schema.optional(Schema.String),
  cacheHits: Schema.optional(NonNegativeInt),
  cacheMisses: Schema.optional(NonNegativeInt),
  failures: Schema.Array(PersistentVerifierFailure),
  durationMs: NonNegativeInt,
});
export type PersistentVerifierResult = typeof PersistentVerifierResult.Type;

export const PersistentVerificationRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  iterationNumber: NonNegativeInt,
  status: Schema.Literals(["in_progress", "completed", "interrupted"]),
  overallPassed: Schema.Boolean,
  aggregateScore: Schema.NullOr(Schema.Number),
  hardFailReasons: Schema.Array(Schema.String),
  results: Schema.Array(PersistentVerifierResult),
  cacheHits: Schema.optional(NonNegativeInt),
  cacheMisses: Schema.optional(NonNegativeInt),
  evaluationDurationMs: Schema.optional(NonNegativeInt),
  dimensions: Schema.optional(Schema.NullOr(PersistentVerificationDimensions)),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type PersistentVerificationRecord = typeof PersistentVerificationRecord.Type;

export const PersistentSessionSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  title: TrimmedNonEmptyString,
  taskKind: PersistentTaskKind,
  timeMode: PersistentTimeMode,
  executionPolicy: PersistentExecutionPolicy,
  status: PersistentSessionStatus,
  statusReason: Schema.NullOr(Schema.String),
  objective: TrimmedNonEmptyString,
  acceptanceCriteria: Schema.Array(TrimmedNonEmptyString),
  steeredConstraints: Schema.Array(PersistentSteeredConstraint),
  config: PersistentSessionConfig,
  artifactDir: TrimmedNonEmptyString,
  startedAt: IsoDateTime,
  deadlineAt: IsoDateTime,
  pausedAt: Schema.NullOr(IsoDateTime),
  pausedAccumulatedMs: NonNegativeInt,
  currentIteration: NonNegativeInt,
  iterationNoProgressStreak: NonNegativeInt,
  objectiveStagnationStreak: NonNegativeInt,
  escalationStage: NonNegativeInt,
  searchCostMicros: NonNegativeInt,
  externalSpendMicros: NonNegativeInt,
  totalInputTokens: NonNegativeInt,
  totalOutputTokens: NonNegativeInt,
  bestVerificationScore: Schema.NullOr(Schema.Number),
  lastCheckpointId: Schema.NullOr(Schema.String),
  leaseOwner: Schema.NullOr(Schema.String),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  leaseEpoch: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type PersistentSessionSummary = typeof PersistentSessionSummary.Type;

export const PersistentArtifactFileInfo = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type PersistentArtifactFileInfo = typeof PersistentArtifactFileInfo.Type;

export const PersistentReadArtifactInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});
export type PersistentReadArtifactInput = typeof PersistentReadArtifactInput.Type;

export const PersistentReadArtifactResult = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  bytes: NonNegativeInt,
  content: Schema.String,
  truncated: Schema.Boolean,
});
export type PersistentReadArtifactResult = typeof PersistentReadArtifactResult.Type;

export const PersistentSessionDetail = Schema.Struct({
  session: PersistentSessionSummary,
  questions: Schema.Array(PersistentQuestionItem),
  tasks: Schema.Array(PersistentTaskRecord),
  sources: Schema.Array(PersistentSourceRecord),
  findings: Schema.Array(PersistentFindingRecord),
  iterations: Schema.Array(PersistentIterationRecord),
  verifications: Schema.Array(PersistentVerificationRecord),
  artifactFiles: Schema.optional(Schema.Array(PersistentArtifactFileInfo)),
});
export type PersistentSessionDetail = typeof PersistentSessionDetail.Type;

export const PersistentCreateSessionInput = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  taskKind: PersistentTaskKind,
  timeMode: Schema.Literals(["until_complete", "time_boxed"]),
  executionPolicy: PersistentExecutionPolicy,
  objective: TrimmedNonEmptyString,
  acceptanceCriteria: Schema.Array(TrimmedNonEmptyString),
  initialQuestions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  harnessId: Schema.optional(PersistentHarnessId),
  executionMode: Schema.optional(PersistentExecutionMode),
  serverId: InferenceServerId,
  approvedEndpointUrl: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  evaluatorServerId: Schema.optional(InferenceServerId),
  evaluatorModel: Schema.optional(TrimmedNonEmptyString),
  artifactDir: Schema.optional(TrimmedNonEmptyString),
  approvedInputPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  maxRuntimeMs: Schema.optional(PositiveInt),
  maxIterationDurationMs: Schema.optional(PositiveInt),
  maxIterations: Schema.optional(PositiveInt),
  operatingProfile: Schema.optional(PersistentOperatingProfile),
  deadlineAccounting: Schema.optional(PersistentDeadlineAccounting),
  retrievalProvider: Schema.optional(Schema.Literals(["duckduckgo_html", "searxng", "mock"])),
  retrievalEndpointUrl: Schema.optional(TrimmedNonEmptyString),
  requiredDeliverables: Schema.optional(Schema.Array(PersistentDeliverableSpec)),
  feedbackMode: Schema.optional(PersistentVerificationFeedbackMode),
  enableEvidenceVerifier: Schema.optional(Schema.Boolean),
  enableShellVerifier: Schema.optional(Schema.Boolean),
  enableRubricVerifier: Schema.optional(Schema.Boolean),
  development: Schema.optional(
    Schema.Struct({
      sourceRepoPath: TrimmedNonEmptyString,
      baseRef: Schema.optional(TrimmedNonEmptyString),
      worktreePath: Schema.optional(TrimmedNonEmptyString),
      worktreeBranch: Schema.optional(TrimmedNonEmptyString),
      protectedPaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
      shellChecks: Schema.Array(PersistentShellCheckSpec),
      allowTestFileEdits: Schema.optional(Schema.Boolean),
      autoCheckpointCommits: Schema.optional(Schema.Boolean),
    }),
  ),
  rubricPassThreshold: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  rubricCriteria: Schema.optional(Schema.Array(PersistentRubricCriterion)),
  contextPolicy: Schema.optional(PersistentContextPolicy),
  minDistinctSources: Schema.optional(NonNegativeInt),
  minDistinctDomains: Schema.optional(NonNegativeInt),
  maxTotalTokens: Schema.optional(PositiveInt),
  runtimeMode: Schema.optional(PersistentSafeRuntimeMode),
});
export type PersistentCreateSessionInput = typeof PersistentCreateSessionInput.Type;

export const OvernightLaunchHours = Schema.Number.check(
  Schema.isBetween({ minimum: 0.08, maximum: 12 }),
);

export const OvernightLaunchInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
  preset: OvernightRunPreset,
  goal: TrimmedNonEmptyString,
  serverId: Schema.optional(InferenceServerId),
  model: Schema.optional(TrimmedNonEmptyString),
  worktreeBranch: Schema.optional(TrimmedNonEmptyString),
  verificationCommand: Schema.optional(TrimmedNonEmptyString),
  maxHours: OvernightLaunchHours,
  tokenBudget: Schema.optional(PositiveInt),
  scheduleCron: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(PersistentSafeRuntimeMode),
});
export type OvernightLaunchInput = typeof OvernightLaunchInput.Type;

export const PersistentSessionRecord = Schema.Struct({
  session: PersistentSessionDetail,
  scheduledTaskId: Schema.optional(TrimmedNonEmptyString),
});
export type PersistentSessionRecord = typeof PersistentSessionRecord.Type;

export const PersistentSessionIdInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type PersistentSessionIdInput = typeof PersistentSessionIdInput.Type;

export const PersistentListSessionsInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  limit: Schema.optional(PositiveInt),
});
export type PersistentListSessionsInput = typeof PersistentListSessionsInput.Type;

export const PersistentSteerSessionInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  instruction: TrimmedNonEmptyString,
});
export type PersistentSteerSessionInput = typeof PersistentSteerSessionInput.Type;

export const PersistentExtendDeadlineInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  extendMs: PositiveInt,
});
export type PersistentExtendDeadlineInput = typeof PersistentExtendDeadlineInput.Type;

export const PersistentCapabilitiesResponse = Schema.Struct({
  harnesses: Schema.Array(PersistentHarnessCapability),
  defaultHarnessId: PersistentHarnessId,
  defaultPolicy: PersistentExecutionPolicy,
});
export type PersistentCapabilitiesResponse = typeof PersistentCapabilitiesResponse.Type;

export class PersistentModeError extends Schema.TaggedError<PersistentModeError>()(
  "PersistentModeError",
  {
    code: Schema.Literals([
      "not_found",
      "invalid_config",
      "policy_violation",
      "uncertified_harness",
      "active_session_exists",
      "invalid_state",
      "endpoint_unapproved",
      "internal_error",
    ]),
    message: TrimmedNonEmptyString,
  },
) {}

export const WsPersistentListSessionsRpc = Rpc.make(PERSISTENT_WS_METHODS.persistentListSessions, {
  payload: PersistentListSessionsInput,
  success: Schema.Array(PersistentSessionSummary),
  error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
});

export const WsPersistentGetSessionRpc = Rpc.make(PERSISTENT_WS_METHODS.persistentGetSession, {
  payload: PersistentSessionIdInput,
  success: PersistentSessionDetail,
  error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
});

export const WsPersistentReadArtifactRpc = Rpc.make(PERSISTENT_WS_METHODS.persistentReadArtifact, {
  payload: PersistentReadArtifactInput,
  success: PersistentReadArtifactResult,
  error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
});

export const WsPersistentCreateSessionRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentCreateSession,
  {
    payload: PersistentCreateSessionInput,
    success: PersistentSessionDetail,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);

export const WsPersistentPauseSessionRpc = Rpc.make(PERSISTENT_WS_METHODS.persistentPauseSession, {
  payload: PersistentSessionIdInput,
  success: PersistentSessionSummary,
  error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
});

export const WsPersistentResumeSessionRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentResumeSession,
  {
    payload: PersistentSessionIdInput,
    success: PersistentSessionSummary,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);

export const WsPersistentCancelSessionRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentCancelSession,
  {
    payload: PersistentSessionIdInput,
    success: PersistentSessionSummary,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);

export const WsPersistentSteerSessionRpc = Rpc.make(PERSISTENT_WS_METHODS.persistentSteerSession, {
  payload: PersistentSteerSessionInput,
  success: PersistentSessionSummary,
  error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
});

export const WsPersistentExtendDeadlineRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentExtendDeadline,
  {
    payload: PersistentExtendDeadlineInput,
    success: PersistentSessionSummary,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);

export const WsPersistentGetCapabilitiesRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentGetCapabilities,
  {
    payload: Schema.Struct({}),
    success: PersistentCapabilitiesResponse,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);

export const WsPersistentLaunchOvernightRpc = Rpc.make(
  PERSISTENT_WS_METHODS.persistentLaunchOvernight,
  {
    payload: OvernightLaunchInput,
    success: PersistentSessionRecord,
    error: Schema.Union([PersistentModeError, EnvironmentAuthorizationError]),
  },
);
