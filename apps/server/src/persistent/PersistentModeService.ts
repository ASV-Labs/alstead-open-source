/**
 * PersistentModeService — Orchestrator-integrated durable execution engine for Persistent Mode.
 *
 * Responsibilities:
 * - Fail-closed session creation validating harness certification, local execution policy,
 *   explicitly approved registered local endpoint, and separated internet vs AI permissions.
 * - Atomic worker leasing, epoch fencing (stale worker protection), atomic iteration claiming,
 *   duplicate dispatch prevention, active-iteration deadline enforcement, and crash recovery.
 * - Recovery of interrupted verifications, reconciliation of `unknown_outcome` side effects,
 *   and automatic regeneration of stale Markdown projections from SQLite.
 * - Registered on Workshop's shared `Scheduler` (`forkParked`) so sessions survive app/OS
 *   restarts without lost in-memory timers.
 *
 * @module persistent/PersistentModeService
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalTimersInEffect:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  PersistentModeError,
  type InferenceServerId,
  type PersistentCapabilitiesResponse,
  type PersistentCreateSessionInput,
  type PersistentExtendDeadlineInput,
  type PersistentListSessionsInput,
  type PersistentReadArtifactInput,
  type PersistentReadArtifactResult,
  type PersistentResourceBudget,
  type PersistentSafeRuntimeMode,
  type PersistentSessionConfig,
  type PersistentSessionDetail,
  type PersistentSessionStatus,
  type PersistentSessionSummary,
  type PersistentSteerSessionInput,
  type PersistentVerificationPolicy,
  type PersistentVerifierResult,
} from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as InferenceAdmission from "../inference/InferenceAdmission.ts";
import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import * as LocalComputeTelemetry from "../inference/LocalComputeTelemetry.ts";
import * as PersistentModeStore from "../persistence/PersistentModeStore.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  captureWorktreeDiffSummary,
  createWorktreeCheckpointCommit,
  provisionIsolatedGitWorktree,
  writeDevelopmentSummaryArtifacts,
} from "./DevelopmentWorkspace.ts";
import {
  computePacingPhase,
  computeResumedDeadlineIso,
  PERSISTENT_HARNESS_CAPABILITY_MATRIX,
  validateExecutionPolicyAndHarness,
} from "./HarnessCapabilities.ts";
import { readAccurateHostMemorySnapshot } from "./HostHardwareDiscovery.ts";
import { runShellVerifier, type ShellVerifierRunOutput } from "./ShellVerifier.ts";
import {
  createApprovedLocalChatCompleter,
  createLocalClaimEvaluator,
  createLocalRubricEvaluator,
  runLocalGatewayIteration,
  type LocalChatCompleter,
} from "./LocalGatewayHarness.ts";
import { DEFAULT_CONTEXT_POLICY } from "./ContextManager.ts";
import {
  hashArtifactDeliverables,
  listSessionArtifactFiles,
  regenerateMarkdownProjections,
  resolveConfinedPath,
} from "./PersistentProjection.ts";
import {
  evaluateResourceGuard,
  readHostBatteryStatus,
  type HostResourceCheckSnapshot,
} from "./PersistentResourceGuard.ts";
import {
  computeActionFingerprint,
  evaluateIterationProgress,
  type ProgressSnapshot,
} from "./ProgressDetector.ts";
import {
  createWebResearchRetrievalProvider,
  type ResearchRetrievalProvider,
} from "./ResearchRetrieval.ts";
import { captureSeparatedHardwareTelemetry, probeRuntimeMetadata } from "./RuntimeProbeAdapter.ts";
import {
  buildVerificationDimensions,
  runArtifactVerifier,
  runEvidenceVerifier,
  runRubricVerifier,
  type RubricCriterionScore,
} from "./VerificationEngine.ts";

const DEFAULT_LEASE_TTL_MS = 90_000;
const LEASE_RENEW_INTERVAL_MS = 25_000;
const DEFAULT_MAX_RUNTIME_MS = 8 * 60 * 60 * 1_000; // 8 hours
const DEFAULT_MAX_ITERATION_DURATION_MS = 10 * 60 * 1_000; // 10 minutes
const DEFAULT_MAX_ITERATIONS = 50;

export interface PersistentRuntimeOverrides {
  readonly workerId?: string | undefined;
  readonly leaseTtlMs?: number | undefined;
  readonly completer?: LocalChatCompleter | undefined;
  readonly retrievalProvider?: ResearchRetrievalProvider | undefined;
  readonly maxToolStepsPerIteration?: number | undefined;
  readonly disableSchedulerRegistration?: boolean | undefined;
  readonly disableVerdictCache?: boolean | undefined;
  readonly disableRuntimeProbe?: boolean | undefined;
  readonly evaluatorModelVersion?: string | undefined;
  readonly resourceSnapshotProvider?: (() => Promise<HostResourceCheckSnapshot>) | undefined;
}

export class PersistentModeService extends Context.Service<
  PersistentModeService,
  {
    readonly getCapabilities: Effect.Effect<PersistentCapabilitiesResponse>;
    readonly listSessions: (
      input?: PersistentListSessionsInput,
    ) => Effect.Effect<ReadonlyArray<PersistentSessionSummary>, PersistentModeError>;
    readonly getSession: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionDetail, PersistentModeError>;
    readonly readArtifact: (
      input: PersistentReadArtifactInput,
    ) => Effect.Effect<PersistentReadArtifactResult, PersistentModeError>;
    readonly createSession: (
      input: PersistentCreateSessionInput,
    ) => Effect.Effect<PersistentSessionDetail, PersistentModeError>;
    readonly pauseSession: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;
    readonly resumeSession: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;
    readonly cancelSession: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;
    readonly steerSession: (
      input: PersistentSteerSessionInput,
    ) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;
    readonly extendDeadline: (
      input: PersistentExtendDeadlineInput,
    ) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;
    /** Executes at most one atomic leased iteration (and verification if requested) for a session. */
    readonly stepSessionOnce: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionDetail | null, PersistentModeError>;
    /** Sweeps all runnable sessions respecting global concurrency cap (= 1 by default). */
    readonly sweepDueSessions: Effect.Effect<void>;
  }
>()("@alstead/server/persistent/PersistentModeService") {}

function buildDefaultVerification(
  input: PersistentCreateSessionInput,
): PersistentVerificationPolicy {
  const isResearch = input.taskKind === "research";
  const isDev = input.taskKind === "development";
  const defaultDeliverables =
    input.requiredDeliverables && input.requiredDeliverables.length > 0
      ? input.requiredDeliverables
      : isResearch
        ? [
            {
              relativePath: "REPORT.md",
              description: "Primary structured research report",
              requiredHeadings: [
                "Executive Summary",
                "Findings",
                "Contradictions",
                "Opportunities",
              ],
              minBytes: 400,
            },
          ]
        : isDev
          ? []
          : [
              {
                relativePath: "OUTPUT.md",
                description: "Primary persistent task output",
                minBytes: 120,
              },
            ];

  const isSolo = input.executionMode === "solo";
  const enableEvidence =
    input.enableEvidenceVerifier !== undefined ? input.enableEvidenceVerifier : isResearch;
  const enableShell =
    input.enableShellVerifier !== undefined
      ? input.enableShellVerifier
      : isDev && input.development !== undefined;
  const enableRubric = input.enableRubricVerifier === true && !isSolo;

  return {
    enableArtifactVerifier: defaultDeliverables.length > 0,
    enableEvidenceVerifier: enableEvidence,
    enableShellVerifier: enableShell,
    enableRubricVerifier: enableRubric,
    feedbackMode: input.feedbackMode ?? (isDev ? "diagnostic" : "prescriptive"),
    requiredDeliverables: defaultDeliverables,
    rubricPassThreshold: input.rubricPassThreshold ?? 85,
    ...(input.rubricCriteria && input.rubricCriteria.length > 0
      ? { rubricCriteria: input.rubricCriteria }
      : {}),
    minDistinctSources: input.minDistinctSources ?? (enableEvidence ? 3 : 0),
    minDistinctDomains: input.minDistinctDomains ?? (enableEvidence ? 2 : 0),
    requireContradictionCheck: enableEvidence,
    requireEvaluatorForCriticalClaims: enableEvidence && !isSolo,
  };
}

export function resolveSafePersistentRuntimeMode(
  mode: PersistentCreateSessionInput["runtimeMode"] | string | undefined,
): PersistentSafeRuntimeMode {
  return mode === "auto" ? "auto" : "approval-required";
}

function buildDefaultBudget(input: PersistentCreateSessionInput): PersistentResourceBudget {
  return {
    maxRuntimeMs: input.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS,
    maxIterationDurationMs: input.maxIterationDurationMs ?? DEFAULT_MAX_ITERATION_DURATION_MS,
    maxIterations: input.maxIterations ?? DEFAULT_MAX_ITERATIONS,
    maxIterationNoProgressStreak: 3,
    maxObjectiveStagnationStreak: 4,
    deadlineAccounting: input.deadlineAccounting ?? "wall_clock",
    pauseOnLowBattery: true,
    lowBatteryPercent: 20,
    thermalProtection: true,
    operatingProfile: input.operatingProfile ?? "balanced",
    resumeOnBoot: input.taskKind === "research" ? "auto" : "prompt",
    searchCostCapMicros: 0,
    externalInferenceBudgetMicros: 0,
    maxExternalConsultations: 0,
    maxStoredSourceBytes: 65_536,
    maxPassagesPerSource: 16,
    ...(input.maxTotalTokens !== undefined ? { maxTotalTokens: input.maxTotalTokens } : {}),
    runtimeMode: resolveSafePersistentRuntimeMode(input.runtimeMode),
  };
}

export const makeWith = (overrides: PersistentRuntimeOverrides = {}) =>
  Effect.gen(function* () {
    const store = yield* PersistentModeStore.PersistentModeStore;
    const configOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const serverRegistryOption = yield* Effect.serviceOption(
      InferenceServerRegistry.InferenceServerRegistry,
    );
    const admissionOption = yield* Effect.serviceOption(InferenceAdmission.InferenceAdmission);
    const localComputeOption = yield* Effect.serviceOption(
      LocalComputeTelemetry.LocalComputeTelemetry,
    );
    const resourceTelemetryOption = yield* Effect.serviceOption(
      ResourceTelemetry.ResourceTelemetry,
    );
    const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);

    const platformOption = yield* Effect.serviceOption(HostProcess.Platform);
    const readResourceSnapshot = (): Effect.Effect<HostResourceCheckSnapshot> =>
      overrides.resourceSnapshotProvider
        ? Effect.tryPromise(() => overrides.resourceSnapshotProvider!()).pipe(
            Effect.orElseSucceed((): HostResourceCheckSnapshot => ({
              battery: { onBattery: false, percent: null },
              thermalState: "unknown",
              memoryPressure: "unknown",
            })),
          )
        : Effect.gen(function* () {
            const hostPlatform = Option.getOrElse(platformOption, () => "linux");
            const battery = yield* Effect.tryPromise(() =>
              readHostBatteryStatus(hostPlatform),
            ).pipe(Effect.orElseSucceed(() => ({ onBattery: false, percent: null })));
            const accurateMem = yield* Effect.tryPromise(() =>
              readAccurateHostMemorySnapshot(hostPlatform),
            ).pipe(Effect.orElseSucceed(() => null));
            const memorySnapshot = Option.isSome(localComputeOption)
              ? yield* localComputeOption.value.getSnapshot().pipe(
                  Effect.map((s) => ({
                    memoryPressure: (s.memory.pressure ??
                      accurateMem?.memoryPressure ??
                      "unknown") as HostResourceCheckSnapshot["memoryPressure"],
                    installedMemoryBytes:
                      accurateMem?.installedMemoryBytes ??
                      (typeof s.memory.totalGb === "number" && s.memory.totalGb > 0
                        ? Math.round(s.memory.totalGb * 1024 ** 3)
                        : null),
                    usedSystemMemoryBytes:
                      accurateMem?.usedSystemMemoryBytes ??
                      (typeof s.memory.usedGb === "number" && s.memory.usedGb >= 0
                        ? Math.round(s.memory.usedGb * 1024 ** 3)
                        : null),
                    swapUsedBytes: accurateMem?.swapUsedBytes ?? null,
                  })),
                  Effect.orElseSucceed(() => ({
                    memoryPressure: (accurateMem?.memoryPressure ??
                      "unknown") as HostResourceCheckSnapshot["memoryPressure"],
                    installedMemoryBytes: accurateMem?.installedMemoryBytes ?? null,
                    usedSystemMemoryBytes: accurateMem?.usedSystemMemoryBytes ?? null,
                    swapUsedBytes: accurateMem?.swapUsedBytes ?? null,
                  })),
                )
              : {
                  memoryPressure: (accurateMem?.memoryPressure ??
                    "unknown") as HostResourceCheckSnapshot["memoryPressure"],
                  installedMemoryBytes: accurateMem?.installedMemoryBytes ?? null,
                  usedSystemMemoryBytes: accurateMem?.usedSystemMemoryBytes ?? null,
                  swapUsedBytes: accurateMem?.swapUsedBytes ?? null,
                };
            const thermalState: HostResourceCheckSnapshot["thermalState"] = Option.isSome(
              resourceTelemetryOption,
            )
              ? yield* resourceTelemetryOption.value.latest.pipe(
                  Effect.map(
                    (s): HostResourceCheckSnapshot["thermalState"] =>
                      s.power.thermalState ?? "unknown",
                  ),
                  Effect.orElseSucceed((): HostResourceCheckSnapshot["thermalState"] => "unknown"),
                )
              : "unknown";
            return {
              battery,
              thermalState,
              memoryPressure: memorySnapshot.memoryPressure,
              installedMemoryBytes: memorySnapshot.installedMemoryBytes,
              usedSystemMemoryBytes: memorySnapshot.usedSystemMemoryBytes,
              swapUsedBytes: memorySnapshot.swapUsedBytes,
            };
          });

    const workerId = overrides.workerId ?? `worker_${NodeCrypto.randomUUID().slice(0, 8)}`;
    const leaseTtlMs = overrides.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const completer = overrides.completer ?? createApprovedLocalChatCompleter();
    const activeAbortControllers = yield* Ref.make(new Map<string, AbortController>());

    const abortActiveSession = (sessionId: string) =>
      Ref.get(activeAbortControllers).pipe(
        Effect.tap((map) =>
          Effect.sync(() => {
            map.get(sessionId)?.abort();
          }),
        ),
        Effect.asVoid,
      );

    const resolveRegisteredServer = (serverId: InferenceServerId) =>
      Effect.gen(function* () {
        const settings = Option.isSome(settingsOption)
          ? yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const snapshots = Option.isSome(serverRegistryOption)
          ? yield* serverRegistryOption.value.current.pipe(Effect.orElseSucceed(() => []))
          : [];
        const cfg = settings?.inferenceServers[serverId];
        const snap = snapshots.find((s) => s.id === serverId);
        return {
          baseUrl: cfg?.baseUrl ?? snap?.baseUrl ?? null,
          enabled: cfg?.enabled ?? snap?.enabled ?? false,
          apiKey: cfg?.apiKey,
          onThisComputer: snap?.onThisComputer ?? true,
          status: snap?.status ?? (cfg?.enabled ? "ready" : "error"),
        };
      });

    const ensureFreshProjections = (detail: PersistentSessionDetail) =>
      Effect.gen(function* () {
        const versions = yield* store.getProjectionVersions(detail.session.id);
        if (!versions) return;
        const execPath = yield* Effect.tryPromise(() =>
          resolveConfinedPath(detail.session.artifactDir, "EXECUTION_SUMMARY.md"),
        ).pipe(Effect.orElseSucceed(() => ({ ok: false as const, error: "path" })));
        let summaryExists = false;
        if (execPath.ok) {
          summaryExists = yield* Effect.tryPromise(() =>
            NodeFSP.access(execPath.fullPath).then(
              () => true,
              () => false,
            ),
          ).pipe(Effect.orElseSucceed(() => false));
        }
        if (versions.writtenVersion < versions.stateVersion || !summaryExists) {
          const passages = yield* store.listPassagesForSession(detail.session.id);
          yield* Effect.tryPromise(() => regenerateMarkdownProjections({ detail, passages })).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          yield* store.markProjectionWritten(detail.session.id, versions.stateVersion);
        }
      });

    const reconcileUnknownSideEffects = (session: PersistentSessionSummary, nowIso: string) =>
      Effect.gen(function* () {
        const marked = yield* store.markStartedOpsUnknownOnRecovery(session.id, nowIso);
        const existingUnknown = yield* store.listUnknownOps(session.id);
        const allUnknown = new Map([...marked, ...existingUnknown].map((op) => [op.id, op]));
        for (const op of allUnknown.values()) {
          if (op.operationKind === "artifact_write") {
            // Reconcile against filesystem: we mark reconciled and note uncertainty rather than blindly duplicating
            yield* store.finishIdempotentOp({
              id: op.id,
              status: "reconciled",
              resultJson: op.resultJson,
              reconciliationNote:
                "Reconciled after crash recovery: inspect artifact directory state before rewriting.",
              nowIso,
            });
          } else {
            yield* store.finishIdempotentOp({
              id: op.id,
              status: "reconciled",
              resultJson: op.resultJson,
              reconciliationNote:
                "External operation had unknown outcome prior to crash; marked reconciled and not automatically replayed.",
              nowIso,
            });
          }
        }
        return allUnknown.size;
      });

    const getRetrievalProviderFor = (
      config: PersistentSessionConfig,
    ): ResearchRetrievalProvider | null => {
      if (!config.permissions.allowInternetResearch) return null;
      if (overrides.retrievalProvider) return overrides.retrievalProvider;
      if (config.retrievalProvider === "mock") {
        return {
          name: "mock",
          search: async ({ query }) => ({
            query,
            provider: "mock",
            results: [],
            retrievalCostMicros: 0,
          }),
          fetchDocument: async ({ url }) => ({
            url,
            canonicalUrl: url,
            title: url,
            domain: "mock.invalid",
            publishedAt: null,
            httpStatus: 404,
            availability: "unavailable",
            credibilityTier: "unverified",
            contentSha256: null,
            contentBytes: 0,
            injectionFlagged: false,
            retrievalCostMicros: 0,
            storedText: null,
            passages: [],
            error: "Mock retrieval provider has no fixture for this URL.",
          }),
        };
      }
      return createWebResearchRetrievalProvider({
        kind: config.retrievalProvider,
        searxngEndpointUrl: config.retrievalEndpointUrl,
      });
    };

    const getSession = (sessionId: string) =>
      store.getSessionDetail(sessionId).pipe(
        Effect.flatMap((detail) =>
          detail
            ? Effect.tryPromise(() => listSessionArtifactFiles(detail.session.artifactDir)).pipe(
                Effect.orElseSucceed(() => []),
                Effect.map((artifactFiles) => ({
                  ...detail,
                  artifactFiles: artifactFiles.map((f) => ({
                    relativePath: f.relativePath,
                    bytes: f.bytes,
                    updatedAt: IsoDateTime.make(f.updatedAt),
                  })),
                })),
              )
            : Effect.fail(
                new PersistentModeError({
                  code: "not_found",
                  message: `Persistent session "${sessionId}" not found.`,
                }),
              ),
        ),
      );

    const readArtifact = (
      input: PersistentReadArtifactInput,
    ): Effect.Effect<PersistentReadArtifactResult, PersistentModeError> =>
      Effect.gen(function* () {
        const summary = yield* store.getSessionSummary(input.sessionId);
        if (!summary) {
          return yield* new PersistentModeError({
            code: "not_found",
            message: `Persistent session "${input.sessionId}" not found.`,
          });
        }
        const resolved = yield* Effect.tryPromise(() =>
          resolveConfinedPath(summary.artifactDir, input.relativePath),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new PersistentModeError({
                code: "invalid_config",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          ),
        );
        if (!resolved.ok) {
          return yield* new PersistentModeError({
            code: "policy_violation",
            message: resolved.error,
          });
        }
        const buf = yield* Effect.tryPromise(() => NodeFSP.readFile(resolved.fullPath)).pipe(
          Effect.mapError(
            () =>
              new PersistentModeError({
                code: "not_found",
                message: `Artifact "${input.relativePath}" not found for session "${input.sessionId}".`,
              }),
          ),
        );
        const MAX_PREVIEW_BYTES = 256_000;
        const truncated = buf.byteLength > MAX_PREVIEW_BYTES;
        return {
          relativePath: NodePath.relative(
            NodePath.resolve(summary.artifactDir),
            resolved.fullPath,
          ).replace(/\\/g, "/"),
          bytes: buf.byteLength,
          content: buf.subarray(0, MAX_PREVIEW_BYTES).toString("utf8"),
          truncated,
        };
      });

    const createSession: PersistentModeService["Service"]["createSession"] = Effect.fn(
      "PersistentModeService.createSession",
    )(function* (input) {
      if ((input.runtimeMode as string | undefined) === "full-access") {
        return yield* new PersistentModeError({
          code: "policy_violation",
          message:
            'Persistent Mode does not permit "full-access" runtimeMode; use "approval-required" or "auto".',
        });
      }
      const harnessId = input.harnessId ?? "local_gateway";
      const allowInternetResearch = input.executionPolicy === "local_with_web";
      const permissions = {
        allowInternetResearch,
        allowExternalInference: false,
        approvedInputPaths: [...(input.approvedInputPaths ?? [])],
        allowWorkspaceRead: input.taskKind === "development",
        allowWorkspaceWrite: input.taskKind === "development",
      };

      const registered = yield* resolveRegisteredServer(input.serverId);
      const normalizedApprovedUrl = yield* validateExecutionPolicyAndHarness({
        harnessId,
        executionPolicy: input.executionPolicy,
        approvedEndpointUrl: input.approvedEndpointUrl,
        registeredServerUrl: registered.baseUrl,
        registeredServerEnabled: registered.enabled,
        registeredServerOnThisComputer: registered.onThisComputer,
        permissions,
      });

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const nowMs = Date.parse(nowIso);
      const budget = buildDefaultBudget(input);
      const deadlineAt = new Date(nowMs + budget.maxRuntimeMs).toISOString();
      const sessionId = `ps_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

      const baseDir = Option.isSome(configOption)
        ? NodePath.join(configOption.value.baseDir, "persistent", sessionId)
        : NodePath.join(process.cwd(), ".alstead", "persistent", sessionId);
      const artifactDir = input.artifactDir?.trim() || baseDir;
      yield* Effect.tryPromise(() => NodeFSP.mkdir(artifactDir, { recursive: true })).pipe(
        Effect.mapError(
          (cause) =>
            new PersistentModeError({
              code: "internal_error",
              message: `Could not create artifact directory "${artifactDir}": ${String(cause)}`,
            }),
        ),
      );

      const executionMode =
        input.executionMode ??
        (input.evaluatorModel && input.evaluatorModel !== input.model
          ? "independent_evaluator"
          : "same_model_isolated");

      if (executionMode === "hybrid_external") {
        return yield* new PersistentModeError({
          code: "policy_violation",
          message:
            "Execution mode 'hybrid_external' requires explicit Phase 2 external consultation authorization and is disabled by default.",
        });
      }

      // Phase 1C: Provision isolated Git worktree for development workloads (original repo untouched!)
      let provisionedDev: PersistentSessionConfig["development"] = undefined;
      if (input.taskKind === "development" && input.development) {
        const devIn = input.development;
        const targetWorktreePath =
          devIn.worktreePath?.trim() || NodePath.join(artifactDir, "worktree");
        const protectedPaths = [...(devIn.protectedPaths ?? [])];
        const prov = yield* Effect.tryPromise(() =>
          provisionIsolatedGitWorktree({
            sessionId,
            sourceRepoPath: devIn.sourceRepoPath,
            baseRef: devIn.baseRef,
            worktreePath: targetWorktreePath,
            worktreeBranch: devIn.worktreeBranch,
            protectedPaths,
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new PersistentModeError({
                code: "invalid_config",
                message: `Failed to provision isolated Git worktree for "${devIn.sourceRepoPath}": ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          ),
        );
        provisionedDev = {
          sourceRepoPath: NodePath.resolve(devIn.sourceRepoPath),
          baseRef: prov.baseCommitSha,
          worktreePath: prov.worktreePath,
          worktreeBranch: prov.worktreeBranch,
          protectedPaths,
          protectedBaselineHashes: prov.protectedBaselineHashes,
          shellChecks: [...devIn.shellChecks],
          allowTestFileEdits: devIn.allowTestFileEdits ?? false,
          autoCheckpointCommits: devIn.autoCheckpointCommits ?? true,
        };
      }

      const sessionConfig: PersistentSessionConfig = {
        strategy: "harness",
        harnessId,
        executionMode,
        approvedEndpointUrl: normalizedApprovedUrl,
        serverId: input.serverId,
        model: input.model,
        ...(executionMode !== "solo" && input.evaluatorServerId
          ? { evaluatorServerId: input.evaluatorServerId }
          : {}),
        ...(executionMode !== "solo" && input.evaluatorModel
          ? { evaluatorModel: input.evaluatorModel }
          : {}),
        retrievalProvider: input.retrievalProvider ?? "duckduckgo_html",
        ...(input.retrievalEndpointUrl ? { retrievalEndpointUrl: input.retrievalEndpointUrl } : {}),
        permissions,
        verification: buildDefaultVerification(input),
        contextPolicy: input.contextPolicy ?? DEFAULT_CONTEXT_POLICY,
        ...(provisionedDev ? { development: provisionedDev } : {}),
        budget,
      };

      const title =
        input.title?.trim() ||
        input.objective.replace(/\s+/g, " ").trim().slice(0, 72) ||
        "Persistent Session";

      const detail = yield* store.createSession({
        id: sessionId,
        threadId: input.threadId ?? null,
        projectId: input.projectId ?? null,
        title,
        taskKind: input.taskKind,
        timeMode: input.timeMode,
        executionPolicy: input.executionPolicy,
        objective: input.objective,
        acceptanceCriteria: input.acceptanceCriteria,
        initialQuestions: input.initialQuestions ?? [],
        config: sessionConfig,
        artifactDir,
        startedAt: nowIso,
        deadlineAt,
      });

      yield* ensureFreshProjections(detail);
      yield* triggerImmediateSweep;
      return detail;
    });

    const stepSessionOnce: PersistentModeService["Service"]["stepSessionOnce"] = Effect.fn(
      "PersistentModeService.stepSessionOnce",
    )(function* (sessionId) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const lease = yield* store.tryAcquireLease({
        sessionId,
        workerId,
        nowIso,
        leaseTtlMs,
      });
      if (lease === null) return null;

      return yield* Effect.ensuring(
        Effect.gen(function* () {
          let detail = yield* store.getSessionDetail(sessionId);
          if (!detail) return null;

          // 1. Recovery hooks: interrupted iterations/verifications, unknown side effects, stale projections
          const recoveredIterations = yield* store.recoverInterruptedIterations(
            sessionId,
            lease.leaseEpoch,
            nowIso,
          );
          yield* store.recoverInterruptedVerifications(sessionId, nowIso);
          const reconciledCount = yield* reconcileUnknownSideEffects(detail.session, nowIso);
          yield* ensureFreshProjections(detail);

          // Reload in case status changed
          detail = (yield* store.getSessionDetail(sessionId)) ?? detail;
          const { session } = detail;

          // 2. Check pause/outage recovery if previously paused for provider/network/resource
          if (
            session.status === "paused_provider_unavailable" ||
            session.status === "paused_network_unavailable" ||
            session.status === "paused_resource_pressure"
          ) {
            const reg = yield* resolveRegisteredServer(session.config.serverId);
            if (
              session.status === "paused_provider_unavailable" &&
              (!reg.enabled || reg.status === "error")
            ) {
              return detail;
            }
            if (session.status === "paused_resource_pressure") {
              const resSnap = yield* readResourceSnapshot();
              const resVerdict = evaluateResourceGuard(resSnap, session.config.budget);
              if (!resVerdict.allowed) {
                return detail;
              }
            }
            const resumed = computeResumedDeadlineIso({
              currentDeadlineIso: session.deadlineAt,
              pausedAtIso: session.pausedAt,
              resumedAtMs: Date.parse(nowIso),
              accounting: session.config.budget.deadlineAccounting,
            });
            yield* store.updateSessionStatus({
              sessionId,
              status: "active",
              statusReason: "Recovered from transient pause.",
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              pausedAt: null,
              deadlineAt: resumed.nextDeadlineIso,
              pausedAccumulatedMs: session.pausedAccumulatedMs + resumed.addedPausedMs,
            });
            detail = (yield* store.getSessionDetail(sessionId)) ?? detail;
          }

          // Re-check runnable state
          if (detail.session.status !== "active" && detail.session.status !== "wrapping_up") {
            return detail;
          }

          // 3. Enforce deadline & iteration budgets BEFORE claiming next iteration
          const pacing = computePacingPhase({
            startedAtIso: detail.session.startedAt,
            deadlineAtIso: detail.session.deadlineAt,
            nowMs: Date.parse(nowIso),
            currentIteration: detail.session.currentIteration,
            maxIterations: detail.session.config.budget.maxIterations,
          });
          if (pacing.expired) {
            yield* store.updateSessionStatus({
              sessionId,
              status: "deadline_exceeded",
              statusReason: `Deadline reached at ${detail.session.deadlineAt}.`,
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              completedAt: nowIso,
            });
            const finalDetail = (yield* store.getSessionDetail(sessionId)) ?? detail;
            yield* ensureFreshProjections(finalDetail);
            return finalDetail;
          }
          if (detail.session.currentIteration >= detail.session.config.budget.maxIterations) {
            yield* store.updateSessionStatus({
              sessionId,
              status: "budget_exceeded",
              statusReason: `Reached maxIterations (${detail.session.config.budget.maxIterations}).`,
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              completedAt: nowIso,
            });
            const finalDetail = (yield* store.getSessionDetail(sessionId)) ?? detail;
            yield* ensureFreshProjections(finalDetail);
            return finalDetail;
          }
          const preMaxTotalTokens = detail.session.config.budget.maxTotalTokens;
          const preTotalTokensUsed =
            detail.session.totalInputTokens + detail.session.totalOutputTokens;
          if (preMaxTotalTokens !== undefined && preTotalTokensUsed >= preMaxTotalTokens) {
            yield* store.updateSessionStatus({
              sessionId,
              status: "budget_exceeded",
              statusReason: `Reached maxTotalTokens (${preTotalTokensUsed}/${preMaxTotalTokens}).`,
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              completedAt: nowIso,
            });
            const finalDetail = (yield* store.getSessionDetail(sessionId)) ?? detail;
            yield* ensureFreshProjections(finalDetail);
            return finalDetail;
          }

          // 3b. Enforce pre-iteration host resource protection (battery, thermal, unified memory)
          const resourceSnapshot = yield* readResourceSnapshot();
          const resourceVerdict = evaluateResourceGuard(
            resourceSnapshot,
            detail.session.config.budget,
          );
          if (!resourceVerdict.allowed) {
            yield* store.updateSessionStatus({
              sessionId,
              status: "paused_resource_pressure",
              statusReason: resourceVerdict.reason,
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              pausedAt: nowIso,
            });
            return (yield* store.getSessionDetail(sessionId)) ?? detail;
          }

          // 4. Verify approved local endpoint is still enabled & healthy (NEVER silently fall back to cloud)
          const registered = yield* resolveRegisteredServer(detail.session.config.serverId);
          if (!registered.enabled || registered.baseUrl === null || registered.status === "error") {
            yield* store.updateSessionStatus({
              sessionId,
              status: "paused_provider_unavailable",
              statusReason: `Pinned local server "${detail.session.config.serverId}" is unavailable. Waiting for recovery (no cloud fallback).`,
              nowIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
              pausedAt: nowIso,
            });
            return (yield* store.getSessionDetail(sessionId)) ?? detail;
          }

          // 5. Capture pre-iteration progress snapshot (always track REPORT.md + worktree diffs)
          const deliverablePaths = Array.from(
            new Set([
              ...detail.session.config.verification.requiredDeliverables.map((d) => d.relativePath),
              "REPORT.md",
            ]),
          );
          const captureDeliverableAndWorktreeHashes = async (
            artifactDir: string,
            dev: { readonly worktreePath: string; readonly baseRef: string } | undefined,
          ): Promise<{
            readonly hashes: Record<string, string>;
            readonly sizes: Record<string, number>;
          }> => {
            const hashes: Record<string, string> = {
              ...(await hashArtifactDeliverables(artifactDir, deliverablePaths)),
            };
            const sizes: Record<string, number> = {};
            for (const rel of deliverablePaths) {
              const resolved = await resolveConfinedPath(artifactDir, rel);
              if (!resolved.ok) continue;
              const st = await NodeFSP.stat(resolved.fullPath).catch(() => null);
              if (st?.isFile()) sizes[rel] = st.size;
            }
            if (dev) {
              try {
                const diff = await captureWorktreeDiffSummary(dev.worktreePath, dev.baseRef);
                const sig = `${diff.headSha}\n${diff.changedFiles.join("\n")}\n---\n${diff.fullDiff}`;
                if (diff.changedFiles.length > 0 || diff.fullDiff.length > 0) {
                  hashes["__worktree_diff__"] = NodeCrypto.createHash("sha256")
                    .update(sig)
                    .digest("hex");
                }
              } catch {
                // Ignore transient worktree diff errors
              }
            }
            return { hashes, sizes };
          };
          const beforePassages = yield* store.listPassagesForSession(sessionId);
          const beforeDeliverables = yield* Effect.tryPromise(() =>
            captureDeliverableAndWorktreeHashes(
              detail.session.artifactDir,
              detail.session.config.development,
            ),
          ).pipe(Effect.orElseSucceed(() => ({ hashes: {}, sizes: {} })));
          const beforeSnapshot: ProgressSnapshot = {
            taskKind: detail.session.taskKind,
            tasks: detail.tasks,
            sources: detail.sources,
            passages: beforePassages,
            findings: detail.findings,
            questions: detail.questions,
            deliverableHashes: beforeDeliverables.hashes,
            deliverableSizes: beforeDeliverables.sizes,
            bestVerificationScore: detail.session.bestVerificationScore,
          };

          // 6. Atomically claim next iteration (prevents duplicate dispatch)
          const claimed = yield* store.claimNextIteration({
            sessionId,
            workerId,
            leaseEpoch: lease.leaseEpoch,
            serverId: detail.session.config.serverId,
            model: detail.session.config.model,
            pacingPhase: pacing.phase,
            nowIso,
          });
          if (claimed === null) return detail;

          // Build feedback from last verification or reconciled crash ops
          const lastVer = detail.verifications[0];
          const feedbackParts: Array<string> = [];
          if (recoveredIterations > 0) {
            feedbackParts.push(
              `Recovery notice: ${recoveredIterations} prior iteration(s) ended unexpectedly (process interruption); resuming cleanly from last committed checkpoint without duplicating completed iterations.`,
            );
          }
          if (reconciledCount > 0) {
            feedbackParts.push(
              `Recovery notice: ${reconciledCount} prior operation(s) were reconciled after interruption. Verify existing artifacts before overwriting.`,
            );
          }
          if (lastVer && !lastVer.overallPassed) {
            const items = lastVer.results.flatMap((r) => r.failures);
            feedbackParts.push(
              `Prior verification FAILED:\n${items
                .slice(0, 10)
                .map(
                  (f) =>
                    `- [${f.code}${f.hardFail ? " HARD FAIL" : ""}] ${f.message} -> Fix: ${f.remediation}`,
                )
                .join("\n")}`,
            );

            // Strategy Adaptation (Section 7): detect >= 2 consecutive identical unresolved failure signatures
            const prevVer = detail.verifications[1];
            const defectSig = (v: typeof lastVer) =>
              v.results
                .flatMap((r) => r.failures.map((f) => `${f.code}:${f.criterion ?? ""}`))
                .toSorted()
                .join("|");
            if (
              prevVer &&
              !prevVer.overallPassed &&
              defectSig(lastVer) === defectSig(prevVer) &&
              (lastVer.aggregateScore ?? 0) <= (prevVer.aggregateScore ?? 0)
            ) {
              feedbackParts.push(
                "STRATEGY ADAPTATION TRIGGERED (2+ consecutive identical verification failures with zero score improvement): Stop repeating the prior approach. Decompose the failing requirement step-by-step, re-read the affected source files and inputs carefully from first principles, identify any hidden edge cases or assumptions, and apply a fundamentally different correction. (Execution model remains strictly pinned.)",
              );
            }
          }

          // 6b. Probe runtime metadata (served vs advertised context, engine, model RAM) cleanly
          const registryModelMeta = Option.isSome(serverRegistryOption)
            ? yield* serverRegistryOption.value.current.pipe(
                Effect.map((snaps) =>
                  snaps
                    .find((s) => s.id === detail.session.config.serverId)
                    ?.models?.find((m) => m.id === detail.session.config.model),
                ),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
          const runtimeProbe =
            overrides.disableRuntimeProbe === true
              ? {
                  runtimeEngine: "openai_compatible" as const,
                  model: detail.session.config.model,
                  modelVersionTag: `${detail.session.config.approvedEndpointUrl}#${detail.session.config.model}`,
                  servedContextWindow: registryModelMeta?.servedContextWindow ?? null,
                  advertisedContextWindow: registryModelMeta?.trainedContextWindow ?? null,
                  quantization: registryModelMeta?.quantization ?? null,
                  parameterSize: null,
                  loadedModelMemoryBytes: null,
                  loadedModelVramBytes: null,
                  inferenceRuntimeMemoryBytes: null,
                  kvCacheBytesPerToken: registryModelMeta?.kvCacheBytesPerToken ?? null,
                }
              : yield* Effect.tryPromise(() =>
                  probeRuntimeMetadata({
                    endpointBaseUrl: detail.session.config.approvedEndpointUrl,
                    model: detail.session.config.model,
                    apiKey: registered.apiKey,
                    registryServedContextWindow: registryModelMeta?.servedContextWindow,
                    registryAdvertisedContextWindow: registryModelMeta?.trainedContextWindow,
                    registryKvCacheBytesPerToken: registryModelMeta?.kvCacheBytesPerToken,
                    registryQuantization: registryModelMeta?.quantization,
                  }),
                ).pipe(
                  Effect.orElseSucceed(() => ({
                    runtimeEngine: "unknown" as const,
                    model: detail.session.config.model,
                    modelVersionTag: `${detail.session.config.approvedEndpointUrl}#${detail.session.config.model}`,
                    servedContextWindow: registryModelMeta?.servedContextWindow ?? null,
                    advertisedContextWindow: registryModelMeta?.trainedContextWindow ?? null,
                    quantization: registryModelMeta?.quantization ?? null,
                    parameterSize: null,
                    loadedModelMemoryBytes: null,
                    loadedModelVramBytes: null,
                    inferenceRuntimeMemoryBytes: null,
                    kvCacheBytesPerToken: registryModelMeta?.kvCacheBytesPerToken ?? null,
                  })),
                );

          // 7. Enforce active-iteration runtime limit & lease heartbeat
          const abortController = new AbortController();
          yield* Ref.update(activeAbortControllers, (m) =>
            new Map(m).set(sessionId, abortController),
          );
          const activeTimeoutMs = Math.max(
            1_000,
            Math.min(pacing.remainingMs, detail.session.config.budget.maxIterationDurationMs),
          );
          const abortTimer = setTimeout(() => abortController.abort(), activeTimeoutMs);
          const renewTimer = setInterval(() => {
            void Effect.runPromise(
              store.renewLease({
                sessionId,
                workerId,
                leaseEpoch: lease.leaseEpoch,
                nowIso: new Date().toISOString(),
                leaseTtlMs,
              }),
            ).then((stillOwned) => {
              if (!stillOwned) abortController.abort();
            });
          }, LEASE_RENEW_INTERVAL_MS);

          let iterOutput;
          try {
            iterOutput = yield* Effect.tryPromise(() =>
              runLocalGatewayIteration({
                detail,
                passages: beforePassages,
                iterationNumber: claimed.iterationNumber,
                pacingPhase: pacing.phase,
                remainingMs: pacing.remainingMs,
                lastFeedback: feedbackParts.length > 0 ? feedbackParts.join("\n\n") : null,
                store,
                retrieval: getRetrievalProviderFor(detail.session.config),
                completer,
                admission: Option.getOrUndefined(admissionOption),
                apiKey: registered.apiKey,
                maxToolSteps: overrides.maxToolStepsPerIteration,
                servedContextWindow: runtimeProbe.servedContextWindow,
                advertisedContextWindow: runtimeProbe.advertisedContextWindow,
                signal: abortController.signal,
              }),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.succeed({
                  endReason: "error" as const,
                  summaryText: "",
                  actions: [],
                  inputTokens: 0,
                  outputTokens: 0,
                  inferenceDurationMs: 0,
                  toolDurationMs: 0,
                  retrievalDurationMs: 0,
                  peakRssBytes: 0,
                  contextTelemetry: null,
                  networkUnavailableDetected: false,
                  errorMessage: String(cause),
                }),
              ),
            );
          } finally {
            clearTimeout(abortTimer);
            clearInterval(renewTimer);
            yield* Ref.update(activeAbortControllers, (m) => {
              const next = new Map(m);
              next.delete(sessionId);
              return next;
            });
          }

          // 8. Reload post-iteration state & optionally run Verification Engine
          const endIso = DateTime.formatIso(yield* DateTime.now);
          const postDetail = (yield* store.getSessionDetail(sessionId)) ?? detail;
          const afterPassages = yield* store.listPassagesForSession(sessionId);
          const afterDeliverables = yield* Effect.tryPromise(() =>
            captureDeliverableAndWorktreeHashes(
              postDetail.session.artifactDir,
              postDetail.session.config.development,
            ),
          ).pipe(Effect.orElseSucceed(() => ({ hashes: {}, sizes: {} })));
          const afterDeliverableHashes = afterDeliverables.hashes;

          let verificationId: string | null = null;
          let verificationPassed = false;
          let verificationScore: number | null = null;
          let verificationDurationMs = 0;

          const devConfig = postDetail.session.config.development;
          const hadDevEdits = iterOutput.actions.some(
            (a) => a.name === "dev_write_file" || a.name === "dev_edit_file",
          );
          const shouldVerify =
            iterOutput.endReason === "verification_requested" ||
            (devConfig !== undefined && (hadDevEdits || pacing.phase === "wrap_up")) ||
            (pacing.phase === "wrap_up" && Object.keys(afterDeliverableHashes).length > 0);

          if (shouldVerify) {
            const verStartedAt = Date.now();
            yield* store.updateSessionStatus({
              sessionId,
              status: "verifying",
              statusReason: `Verifying iteration ${claimed.iterationNumber}.`,
              nowIso: endIso,
              expectedLease: { workerId, leaseEpoch: lease.leaseEpoch },
            });
            verificationId = yield* store.startVerification({
              sessionId,
              iterationNumber: claimed.iterationNumber,
              nowIso: endIso,
            });

            const results: Array<PersistentVerifierResult> = [];
            let deliverableTexts: ReadonlyMap<string, string> = new Map();
            const feedbackMode =
              postDetail.session.config.verification.feedbackMode ?? "prescriptive";

            if (
              postDetail.session.config.verification.enableArtifactVerifier &&
              postDetail.session.config.verification.requiredDeliverables.length > 0
            ) {
              const artifactRes = yield* Effect.tryPromise(() =>
                runArtifactVerifier({
                  artifactDir: postDetail.session.artifactDir,
                  deliverables: postDetail.session.config.verification.requiredDeliverables,
                  feedbackMode,
                }),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new PersistentModeError({
                      code: "internal_error",
                      message: `ArtifactVerifier failed: ${String(cause)}`,
                    }),
                ),
              );
              results.push(artifactRes.result);
              deliverableTexts = artifactRes.deliverableTexts;
            }

            // Phase 1C: ShellVerifier + isolated worktree diff/checkpoint artifacts
            let shellOut: ShellVerifierRunOutput | null = null;
            if (postDetail.session.config.verification.enableShellVerifier && devConfig) {
              // Extract previously passing check IDs from prior verification breakdowns for regression detection
              const priorPassingIds = new Set<string>();
              for (const priorVer of detail.verifications) {
                const priorShell = priorVer.results.find((r) => r.verifierKind === "shell");
                if (priorShell?.scoreBreakdown) {
                  for (const m of priorShell.scoreBreakdown.matchAll(/([a-zA-Z0-9_-]+)=PASS/g)) {
                    if (m[1]) priorPassingIds.add(m[1]);
                  }
                }
              }

              shellOut = yield* Effect.tryPromise(() =>
                runShellVerifier({
                  devConfig,
                  feedbackMode,
                  priorPassingCheckIds: priorPassingIds,
                }),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new PersistentModeError({
                      code: "internal_error",
                      message: `ShellVerifier failed: ${String(cause)}`,
                    }),
                ),
              );
              results.push(shellOut.result);

              // Create isolated worktree checkpoint commit when not tampered & write reviewable diff summary
              if (!shellOut.tamperingDetected && devConfig.autoCheckpointCommits !== false) {
                yield* Effect.tryPromise(() =>
                  createWorktreeCheckpointCommit({
                    worktreePath: devConfig.worktreePath,
                    iterationNumber: claimed.iterationNumber,
                    summary: shellOut?.result.passed
                      ? "shell verification passed"
                      : "iteration snapshot",
                  }),
                ).pipe(Effect.orElseSucceed(() => null));
              }
              const diffSummary = yield* Effect.tryPromise(() =>
                captureWorktreeDiffSummary(devConfig.worktreePath, devConfig.baseRef),
              ).pipe(Effect.orElseSucceed(() => null));
              if (diffSummary) {
                const verSummaryText = shellOut.checks
                  .map(
                    (c) =>
                      `- **${c.label}** (\`${c.kind}\`): ${c.passed ? "PASS" : `FAIL (exit=${c.exitCode})`} (${c.durationMs}ms)`,
                  )
                  .join("\n");
                yield* Effect.tryPromise(() =>
                  writeDevelopmentSummaryArtifacts({
                    artifactDir: postDetail.session.artifactDir,
                    devConfig,
                    diff: diffSummary,
                    objective: postDetail.session.objective,
                    status: shellOut?.result.passed ? "verified_pass" : "verification_failed",
                    verificationSummary: verSummaryText || shellOut?.result.scoreBreakdown || "",
                  }),
                ).pipe(Effect.orElseSucceed(() => undefined));

                // Expose CHANGES.diff + IMPLEMENTATION_SUMMARY.md to RubricVerifier when independent review is enabled
                const devDeliverables = new Map(deliverableTexts);
                devDeliverables.set(
                  "CHANGES.diff",
                  diffSummary.fullDiff || "(no tracked code diff)",
                );
                devDeliverables.set("DIFF_STAT.txt", diffSummary.diffStat);
                deliverableTexts = devDeliverables;
              }
            }

            if (postDetail.session.config.verification.enableEvidenceVerifier) {
              const evalModel =
                postDetail.session.config.evaluatorModel ?? postDetail.session.config.model;
              const isSeparateModel =
                postDetail.session.config.evaluatorModel !== undefined &&
                postDetail.session.config.evaluatorModel !== postDetail.session.config.model;
              const claimEvaluator = postDetail.session.config.verification
                .requireEvaluatorForCriticalClaims
                ? createLocalClaimEvaluator({
                    endpointBaseUrl: postDetail.session.config.approvedEndpointUrl,
                    apiKey: registered.apiKey,
                    model: evalModel,
                    ...(overrides.evaluatorModelVersion !== undefined
                      ? { modelVersion: overrides.evaluatorModelVersion }
                      : {}),
                    independence: isSeparateModel
                      ? "independent_local_model"
                      : "same_model_isolated",
                    completer,
                  })
                : undefined;

              const verdictCache =
                overrides.disableVerdictCache === true
                  ? undefined
                  : {
                      get: async (cacheKey: string) => {
                        const hit = await Effect.runPromise(
                          store.getVerdictCache(cacheKey, new Date().toISOString()),
                        );
                        return hit
                          ? {
                              verdict: hit.verdict,
                              rationale: hit.rationale,
                              independence: hit.independence,
                            }
                          : null;
                      },
                      put: async (entry: {
                        readonly cacheKey: string;
                        readonly findingCanonicalId: string;
                        readonly evaluatorModel: string;
                        readonly evaluatorModelVersion: string;
                        readonly promptVersion: string;
                        readonly policyVersion: string;
                        readonly verdict: "supported" | "disputed" | "inconclusive";
                        readonly rationale: string;
                        readonly independence: PersistentVerifierResult["independence"];
                      }) => {
                        await Effect.runPromise(
                          store.putVerdictCache({
                            ...entry,
                            sessionId,
                            nowIso: new Date().toISOString(),
                          }),
                        );
                      },
                    };

              const evidenceRes = yield* Effect.tryPromise(() =>
                runEvidenceVerifier({
                  detail: postDetail,
                  passages: afterPassages,
                  deliverableTexts,
                  claimEvaluator,
                  verdictCache,
                  onClaimEvaluated: async ({ claim, nextState, evaluatorNote, evaluatedBy }) => {
                    await Effect.runPromise(
                      store.recordFinding({
                        sessionId,
                        id: claim.id,
                        kind: claim.kind,
                        criticality: claim.criticality,
                        requestedState: nextState,
                        actor: "evaluator",
                        statement: claim.statement,
                        questionIds: claim.questionIds,
                        supportingSourceKeys: claim.supportingSourceKeys,
                        supportingPassageIds: claim.supportingPassageIds,
                        contradictingSourceKeys: claim.contradictingSourceKeys,
                        evaluatorNote,
                        evaluatedBy,
                        iterationNumber: claimed.iterationNumber,
                        nowIso: new Date().toISOString(),
                      }),
                    );
                  },
                }),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new PersistentModeError({
                      code: "internal_error",
                      message: `EvidenceVerifier failed: ${String(cause)}`,
                    }),
                ),
              );
              results.push(evidenceRes);
            }

            let rubricCriterionScores: ReadonlyArray<RubricCriterionScore> = [];
            if (
              postDetail.session.config.verification.enableRubricVerifier &&
              postDetail.session.config.executionMode !== "solo"
            ) {
              const evalModel =
                postDetail.session.config.evaluatorModel ?? postDetail.session.config.model;
              const isSeparateModel =
                postDetail.session.config.evaluatorModel !== undefined &&
                postDetail.session.config.evaluatorModel !== postDetail.session.config.model;
              const rubricEvaluator = createLocalRubricEvaluator({
                endpointBaseUrl: postDetail.session.config.approvedEndpointUrl,
                apiKey: registered.apiKey,
                model: evalModel,
                ...(overrides.evaluatorModelVersion !== undefined
                  ? { modelVersion: overrides.evaluatorModelVersion }
                  : {}),
                independence: isSeparateModel ? "independent_local_model" : "same_model_isolated",
                completer,
              });
              const rubricRes = yield* Effect.tryPromise(() =>
                runRubricVerifier({
                  detail: postDetail,
                  deliverableTexts,
                  rubricEvaluator,
                }),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new PersistentModeError({
                      code: "internal_error",
                      message: `RubricVerifier failed: ${String(cause)}`,
                    }),
                ),
              );
              results.push(rubricRes.result);
              rubricCriterionScores = rubricRes.criterionScores;
            }

            const hardFailReasons = results.flatMap((r) =>
              r.failures.filter((f) => f.hardFail).map((f) => `${f.code}: ${f.message}`),
            );
            const numericScores = results
              .map((r) => r.score)
              .filter((s): s is number => typeof s === "number");
            verificationScore =
              numericScores.length > 0
                ? Math.round(numericScores.reduce((a, b) => a + b, 0) / numericScores.length)
                : null;
            verificationPassed = hardFailReasons.length === 0 && results.every((r) => r.passed);
            verificationDurationMs = Math.max(0, Date.now() - verStartedAt);
            const totalCacheHits = results.reduce((acc, r) => acc + (r.cacheHits ?? 0), 0);
            const totalCacheMisses = results.reduce((acc, r) => acc + (r.cacheMisses ?? 0), 0);
            const postVerDetail = (yield* store.getSessionDetail(sessionId)) ?? postDetail;
            const dimensions = buildVerificationDimensions({
              detail: postVerDetail,
              results,
              rubricCriterionScores,
              hardFailReasons,
              overallPassed: verificationPassed,
              secondaryAggregateScore: verificationScore,
              terminationReason: verificationPassed ? "verification_passed" : null,
              ...(shellOut
                ? {
                    shellSummary: {
                      checksPassed: shellOut.passingCheckIds.length,
                      checksTotal: shellOut.checks.length,
                      regressionsDetected: shellOut.regressionsDetected,
                      tamperingDetected: shellOut.tamperingDetected,
                    },
                  }
                : {}),
            });

            yield* store.completeVerification({
              verificationId,
              sessionId,
              overallPassed: verificationPassed,
              aggregateScore: verificationScore,
              hardFailReasons,
              results,
              cacheHits: totalCacheHits,
              cacheMisses: totalCacheMisses,
              evaluationDurationMs: verificationDurationMs,
              dimensions,
              nowIso: DateTime.formatIso(yield* DateTime.now),
            });
          }

          // 9. Compute separated progress delta (Activity vs Evidence vs Objective Advancement)
          const refreshedAfterVer = (yield* store.getSessionDetail(sessionId)) ?? postDetail;
          const afterSnapshot: ProgressSnapshot = {
            taskKind: refreshedAfterVer.session.taskKind,
            tasks: refreshedAfterVer.tasks,
            sources: refreshedAfterVer.sources,
            passages: afterPassages,
            findings: refreshedAfterVer.findings,
            questions: refreshedAfterVer.questions,
            deliverableHashes: afterDeliverableHashes,
            deliverableSizes: afterDeliverables.sizes,
            bestVerificationScore:
              verificationScore !== null
                ? Math.max(refreshedAfterVer.session.bestVerificationScore ?? 0, verificationScore)
                : refreshedAfterVer.session.bestVerificationScore,
          };
          const actionFingerprint = computeActionFingerprint(iterOutput.actions);
          const recentFingerprints = detail.iterations
            .map((it) => it.actionFingerprint)
            .filter((fp): fp is string => Boolean(fp));

          const { delta } = evaluateIterationProgress({
            before: beforeSnapshot,
            after: afterSnapshot,
            acceptanceCriteria: detail.session.acceptanceCriteria,
            toolCallsCount: iterOutput.actions.length,
            outputTokens: iterOutput.outputTokens,
            currentActionFingerprint: actionFingerprint,
            recentActionFingerprints: recentFingerprints,
          });

          // 10. Determine next status & independent stagnation streaks
          const latestNowIso = DateTime.formatIso(yield* DateTime.now);
          const postPacing = computePacingPhase({
            startedAtIso: detail.session.startedAt,
            deadlineAtIso: detail.session.deadlineAt,
            nowMs: Date.parse(latestNowIso),
            currentIteration: claimed.iterationNumber,
            maxIterations: detail.session.config.budget.maxIterations,
          });

          let nextIterStreak =
            delta.evidenceAcquired || delta.objectiveAdvanced
              ? 0
              : detail.session.iterationNoProgressStreak + 1;
          let nextObjStagnation = delta.objectiveAdvanced
            ? 0
            : detail.session.objectiveStagnationStreak + 1;
          let nextEscalationStage = detail.session.escalationStage;
          let nextStatus: PersistentSessionStatus = "active";
          let statusReason: string | null = null;

          // Respect external user pause/cancel that happened while iteration ran
          const liveCheck = yield* store.getSessionSummary(sessionId);
          if (liveCheck?.status === "paused_by_user" || liveCheck?.status === "cancelled") {
            nextStatus = liveCheck.status;
            statusReason = liveCheck.statusReason;
          } else if (verificationPassed) {
            nextStatus = "completed";
            statusReason = `Completed and passed verification at iteration ${claimed.iterationNumber} (score=${verificationScore ?? "n/a"}).`;
          } else if (
            iterOutput.endReason === "error" &&
            iterOutput.errorMessage !== undefined &&
            /(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|HTTP 50[234])/i.test(
              iterOutput.errorMessage,
            )
          ) {
            nextStatus = "paused_provider_unavailable";
            statusReason = `Pinned local inference provider unreachable (no cloud fallback): ${iterOutput.errorMessage}`;
            nextIterStreak = detail.session.iterationNoProgressStreak;
            nextObjStagnation = detail.session.objectiveStagnationStreak;
          } else if (iterOutput.networkUnavailableDetected) {
            nextStatus = "paused_network_unavailable";
            statusReason = "All web retrieval attempts failed due to network unavailability.";
            nextIterStreak = detail.session.iterationNoProgressStreak;
            nextObjStagnation = detail.session.objectiveStagnationStreak;
          } else if (postPacing.expired) {
            nextStatus = "deadline_exceeded";
            statusReason = `Deadline reached at ${detail.session.deadlineAt}.`;
          } else if (claimed.iterationNumber >= detail.session.config.budget.maxIterations) {
            nextStatus = "budget_exceeded";
            statusReason = `Reached maxIterations (${detail.session.config.budget.maxIterations}).`;
          } else if (
            detail.session.config.budget.maxTotalTokens !== undefined &&
            detail.session.totalInputTokens +
              detail.session.totalOutputTokens +
              iterOutput.inputTokens +
              iterOutput.outputTokens >=
              detail.session.config.budget.maxTotalTokens
          ) {
            const postTotalTokens =
              detail.session.totalInputTokens +
              detail.session.totalOutputTokens +
              iterOutput.inputTokens +
              iterOutput.outputTokens;
            nextStatus = "budget_exceeded";
            statusReason = `Reached maxTotalTokens (${postTotalTokens}/${detail.session.config.budget.maxTotalTokens}).`;
          } else if (
            nextObjStagnation >= detail.session.config.budget.maxObjectiveStagnationStreak ||
            nextIterStreak >= detail.session.config.budget.maxIterationNoProgressStreak + 1
          ) {
            nextStatus = "paused_stalled";
            nextEscalationStage = Math.min(4, detail.session.escalationStage + 1);
            const reviewHint =
              detail.session.taskKind === "research"
                ? "Review UNRESOLVED_QUESTIONS.md or steer to resume."
                : "Review EXECUTION_SUMMARY.md (or REPORT.md) or steer to resume.";
            statusReason = `Paused due to stagnation (objectiveStagnation=${nextObjStagnation}, iterationNoProgress=${nextIterStreak}). ${reviewHint}`;
          } else {
            if (!delta.objectiveAdvanced) {
              nextEscalationStage = Math.min(3, detail.session.escalationStage + 1);
            } else {
              nextEscalationStage = 0;
            }
            nextStatus = postPacing.phase === "wrap_up" ? "wrapping_up" : "active";
          }

          const platformStr = Option.isSome(platformOption) ? platformOption.value : "unknown";
          const hardwareTelemetry = yield* Effect.tryPromise(() =>
            captureSeparatedHardwareTelemetry({
              probe: runtimeProbe,
              resourceSnapshot,
              platform: platformStr,
              modelLoadEventsObserved:
                claimed.iterationNumber === 1 && runtimeProbe.loadedModelMemoryBytes !== null
                  ? 1
                  : 0,
              nowIso: latestNowIso,
            }),
          ).pipe(Effect.orElseSucceed(() => null));

          // 11. Transactionally commit iteration checkpoint (epoch-fenced against stale workers!)
          yield* store.commitIterationCheckpoint({
            sessionId,
            workerId,
            leaseEpoch: lease.leaseEpoch,
            iterationId: claimed.id,
            iterationNumber: claimed.iterationNumber,
            endReason: iterOutput.endReason,
            progressDelta: delta,
            actionFingerprint,
            toolCallsCount: iterOutput.actions.length,
            inputTokens: iterOutput.inputTokens,
            outputTokens: iterOutput.outputTokens,
            inferenceDurationMs: iterOutput.inferenceDurationMs,
            toolDurationMs: iterOutput.toolDurationMs,
            retrievalDurationMs: iterOutput.retrievalDurationMs,
            verificationDurationMs,
            peakRssBytes: iterOutput.peakRssBytes,
            contextTelemetry: iterOutput.contextTelemetry,
            hardwareTelemetry,
            nextStatus,
            statusReason,
            nextIterationNoProgressStreak: nextIterStreak,
            nextObjectiveStagnationStreak: nextObjStagnation,
            nextEscalationStage,
            deliverableHashes: afterDeliverableHashes,
            checkpointSummary: iterOutput.summaryText.slice(0, 600),
            verificationId,
            bestVerificationScore: verificationScore,
            nowIso: latestNowIso,
          });

          const committedDetail = (yield* store.getSessionDetail(sessionId)) ?? refreshedAfterVer;
          yield* ensureFreshProjections(committedDetail);
          return committedDetail;
        }),
        store
          .releaseLease({
            sessionId,
            workerId,
            leaseEpoch: lease.leaseEpoch,
            nowIso: new Date().toISOString(),
          })
          .pipe(Effect.ignore),
      );
    });

    const sweepDueSessions = Effect.gen(function* () {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const runnable = yield* store
        .listRunnableSessions(nowIso)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PersistentSessionSummary>));
      // Enforce default global concurrency = 1 so local unified memory never thrashes
      const candidate = runnable[0];
      if (!candidate) return;
      yield* stepSessionOnce(candidate.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("persistent-mode.sweep.step-failed", {
            sessionId: candidate.id,
            cause,
          }),
        ),
      );
    });

    const sweepPermit = yield* Semaphore.make(1);
    const runSweepExclusive = sweepDueSessions.pipe(
      sweepPermit.withPermitsIfAvailable(1),
      Effect.asVoid,
    );

    const triggerImmediateSweep =
      overrides.disableSchedulerRegistration === true
        ? Effect.void
        : Effect.forkDetach(runSweepExclusive).pipe(Effect.asVoid);

    if (overrides.disableSchedulerRegistration !== true) {
      if (Option.isSome(schedulerOption)) {
        yield* schedulerOption.value.register("persistent-mode", runSweepExclusive);
      } else {
        yield* Effect.sleep("5 seconds").pipe(
          Effect.andThen(runSweepExclusive),
          Effect.forever,
          Effect.forkScoped,
        );
      }
    }

    return PersistentModeService.of({
      getCapabilities: Effect.succeed({
        harnesses: [...PERSISTENT_HARNESS_CAPABILITY_MATRIX],
        defaultHarnessId: "local_gateway",
        defaultPolicy: "local_with_web",
      }),
      listSessions: (input) => store.listSessions(input),
      getSession,
      readArtifact,
      createSession,
      pauseSession: (sessionId) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* abortActiveSession(sessionId);
          const updated = yield* store.updateSessionStatus({
            sessionId,
            status: "paused_by_user",
            statusReason: "Paused by user.",
            nowIso,
            pausedAt: nowIso,
          });
          if (!updated) {
            return yield* new PersistentModeError({
              code: "not_found",
              message: `Persistent session "${sessionId}" not found.`,
            });
          }
          return updated;
        }),
      resumeSession: (sessionId) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const current = yield* store.getSessionSummary(sessionId);
          if (!current) {
            return yield* new PersistentModeError({
              code: "not_found",
              message: `Persistent session "${sessionId}" not found.`,
            });
          }
          const resumed = computeResumedDeadlineIso({
            currentDeadlineIso: current.deadlineAt,
            pausedAtIso: current.pausedAt,
            resumedAtMs: Date.parse(nowIso),
            accounting: current.config.budget.deadlineAccounting,
          });
          const updated = yield* store.updateSessionStatus({
            sessionId,
            status: "active",
            statusReason: null,
            nowIso,
            pausedAt: null,
            deadlineAt: resumed.nextDeadlineIso,
            pausedAccumulatedMs: current.pausedAccumulatedMs + resumed.addedPausedMs,
            completedAt: null,
            resetStagnation: true,
          });
          yield* triggerImmediateSweep;
          return updated ?? current;
        }),
      cancelSession: (sessionId) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* abortActiveSession(sessionId);
          const updated = yield* store.updateSessionStatus({
            sessionId,
            status: "cancelled",
            statusReason: "Cancelled by user.",
            nowIso,
            completedAt: nowIso,
          });
          if (!updated) {
            return yield* new PersistentModeError({
              code: "not_found",
              message: `Persistent session "${sessionId}" not found.`,
            });
          }
          return updated;
        }),
      steerSession: (input) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const steered = yield* store.appendSteeredConstraint({
            sessionId: input.sessionId,
            text: input.instruction,
            nowIso,
          });
          if (steered.status === "paused_stalled") {
            const woken = yield* store.updateSessionStatus({
              sessionId: input.sessionId,
              status: "active",
              statusReason: "Resumed automatically after user steering.",
              nowIso,
              pausedAt: null,
              resetStagnation: true,
            });
            yield* triggerImmediateSweep;
            return woken ?? steered;
          }
          return steered;
        }),
      extendDeadline: (input) =>
        Effect.gen(function* () {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          return yield* store.extendDeadline({
            sessionId: input.sessionId,
            extendMs: input.extendMs,
            nowIso,
          });
        }),
      stepSessionOnce,
      sweepDueSessions,
    });
  });

export const layer = Layer.effect(PersistentModeService, makeWith());
