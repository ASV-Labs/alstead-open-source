/**
 * PersistentModeStore — SQLite WAL transactional persistence layer for Persistent Mode.
 *
 * Guarantees:
 * - Database-enforced active-session uniqueness per thread (Migration 067 partial unique index)
 * - Atomic worker leases with epoch fencing (`lease_owner`, `lease_expires_at`, `lease_epoch`)
 * - Atomic iteration claiming (`UNIQUE(session_id, iteration_number)`) preventing duplicate dispatch
 * - Transactional checkpoint commits & stale Markdown projection version tracking
 * - Interrupted verification recovery & `unknown_outcome` idempotent operation reconciliation
 *
 * @module persistence/PersistentModeStore
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";

import {
  IsoDateTime,
  PersistentModeError,
  type InferenceServerId,
  type PersistentContextTelemetry,
  type PersistentEvaluatorIndependence,
  type PersistentEvidenceState,
  type PersistentExecutionPolicy,
  type PersistentFindingLifecycleStatus,
  type PersistentFindingRecord,
  type PersistentHardwareTelemetry,
  type PersistentIterationRecord,
  type PersistentPassageRecord,
  type PersistentProgressDelta,
  type PersistentQuestionItem,
  type PersistentSessionConfig,
  type PersistentSessionDetail,
  type PersistentSessionStatus,
  type PersistentSessionSummary,
  type PersistentSourceAvailability,
  type PersistentSourceCredibility,
  type PersistentSourceRecord,
  type PersistentSteeredConstraint,
  type PersistentTaskKind,
  type PersistentTaskRecord,
  type PersistentTimeMode,
  type PersistentVerificationDimensions,
  type PersistentVerificationRecord,
  type PersistentVerifierResult,
  type ProjectId,
  type ThreadId,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const isPersistentModeError = Schema.is(PersistentModeError);

export interface LeaseClaim {
  readonly sessionId: string;
  readonly workerId: string;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string;
}

export interface IdempotentOpRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly operationKind: string;
  readonly argsSha256: string;
  readonly status: "started" | "completed" | "failed" | "unknown_outcome" | "reconciled";
  readonly resultJson: string | null;
  readonly reconciliationNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersistentCheckpointRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly iterationNumber: number;
  readonly stateVersion: number;
  readonly deliverableHashes: Readonly<Record<string, string>>;
  readonly summaryText: string;
  readonly createdAt: string;
}

interface SessionRow {
  readonly id: string;
  readonly thread_id: string | null;
  readonly project_id: string | null;
  readonly title: string;
  readonly task_kind: string;
  readonly time_mode: string;
  readonly execution_policy: string;
  readonly status: string;
  readonly status_reason: string | null;
  readonly objective: string;
  readonly acceptance_criteria_json: string;
  readonly steered_constraints_json: string;
  readonly config_json: string;
  readonly artifact_dir: string;
  readonly started_at: string;
  readonly deadline_at: string;
  readonly paused_at: string | null;
  readonly paused_accumulated_ms: number;
  readonly current_iteration: number;
  readonly iteration_no_progress_streak: number;
  readonly objective_stagnation_streak: number;
  readonly escalation_stage: number;
  readonly search_cost_micros: number;
  readonly external_spend_micros: number;
  readonly total_input_tokens: number;
  readonly total_output_tokens: number;
  readonly best_verification_score: number | null;
  readonly last_checkpoint_id: string | null;
  readonly projection_version: number;
  readonly projection_written_version: number;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly lease_epoch: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSessionSummary(row: SessionRow): PersistentSessionSummary {
  return {
    id: row.id,
    threadId: (row.thread_id ?? null) as ThreadId | null,
    projectId: (row.project_id ?? null) as ProjectId | null,
    title: row.title,
    taskKind: row.task_kind as PersistentTaskKind,
    timeMode: row.time_mode as PersistentTimeMode,
    executionPolicy: row.execution_policy as PersistentExecutionPolicy,
    status: row.status as PersistentSessionStatus,
    statusReason: row.status_reason,
    objective: row.objective,
    acceptanceCriteria: parseJson<Array<string>>(row.acceptance_criteria_json, []),
    steeredConstraints: parseJson<Array<PersistentSteeredConstraint>>(
      row.steered_constraints_json,
      [],
    ),
    config: parseJson<PersistentSessionConfig>(row.config_json, {} as PersistentSessionConfig),
    artifactDir: row.artifact_dir,
    startedAt: IsoDateTime.make(row.started_at),
    deadlineAt: IsoDateTime.make(row.deadline_at),
    pausedAt: row.paused_at ? IsoDateTime.make(row.paused_at) : null,
    pausedAccumulatedMs: row.paused_accumulated_ms,
    currentIteration: row.current_iteration,
    iterationNoProgressStreak: row.iteration_no_progress_streak,
    objectiveStagnationStreak: row.objective_stagnation_streak,
    escalationStage: row.escalation_stage,
    searchCostMicros: row.search_cost_micros,
    externalSpendMicros: row.external_spend_micros,
    totalInputTokens: row.total_input_tokens,
    totalOutputTokens: row.total_output_tokens,
    bestVerificationScore: row.best_verification_score,
    lastCheckpointId: row.last_checkpoint_id,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at ? IsoDateTime.make(row.lease_expires_at) : null,
    leaseEpoch: row.lease_epoch,
    createdAt: IsoDateTime.make(row.created_at),
    updatedAt: IsoDateTime.make(row.updated_at),
    completedAt: row.completed_at ? IsoDateTime.make(row.completed_at) : null,
  };
}

function mapSqlError(operation: string, cause: unknown): PersistentModeError {
  const msg = cause instanceof Error ? cause.message : String(cause);
  if (
    msg.includes("idx_persistent_sessions_one_active_per_thread") ||
    msg.includes("UNIQUE constraint failed: persistent_sessions")
  ) {
    return new PersistentModeError({
      code: "active_session_exists",
      message: "An active Persistent Mode session already exists for this thread.",
    });
  }
  return new PersistentModeError({
    code: "internal_error",
    message: `PersistentModeStore.${operation} failed: ${msg}`,
  });
}

export interface VerdictCacheEntry {
  readonly cacheKey: string;
  readonly sessionId: string;
  readonly findingCanonicalId: string;
  readonly evaluatorModel: string;
  readonly evaluatorModelVersion: string;
  readonly promptVersion: string;
  readonly policyVersion: string;
  readonly verdict: "supported" | "disputed" | "inconclusive";
  readonly rationale: string;
  readonly independence: PersistentEvaluatorIndependence;
  readonly hitCount: number;
  readonly createdAt: string;
  readonly lastHitAt: string;
}

/**
 * Strips trailing version/revision suffixes (e.g. `f4_v5`, `f4-rev2`, `f4@r3`) so local models
 * inventing versioned IDs resolve cleanly onto a single stable canonical finding identity.
 */
export function normalizeCanonicalFindingId(rawId: string): string {
  const trimmed = rawId.trim();
  const stripped = trimmed.replace(/(?:@r\d+|(?:[_-](?:v|ver|rev)\d+))+$/i, "");
  return stripped.length > 0 ? stripped : trimmed;
}

function normalizedStatementTokens(text: string): ReadonlySet<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4),
  );
}

function areStatementsNearDuplicate(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase().replace(/\s+/g, " ");
  const normB = b.trim().toLowerCase().replace(/\s+/g, " ");
  if (normA === normB) return true;
  const setA = normalizedStatementTokens(normA);
  const setB = normalizedStatementTokens(normB);
  if (setA.size === 0 || setB.size === 0) return false;
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 && inter / union >= 0.8;
}

function sortedArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].toSorted();
  const sb = [...b].toSorted();
  return sa.every((v, idx) => v === sb[idx]);
}

export class PersistentModeStore extends Context.Service<
  PersistentModeStore,
  {
    readonly createSession: (input: {
      readonly id: string;
      readonly threadId: ThreadId | null;
      readonly projectId: ProjectId | null;
      readonly title: string;
      readonly taskKind: PersistentTaskKind;
      readonly timeMode: PersistentTimeMode;
      readonly executionPolicy: PersistentExecutionPolicy;
      readonly objective: string;
      readonly acceptanceCriteria: ReadonlyArray<string>;
      readonly initialQuestions: ReadonlyArray<string>;
      readonly config: PersistentSessionConfig;
      readonly artifactDir: string;
      readonly startedAt: string;
      readonly deadlineAt: string;
    }) => Effect.Effect<PersistentSessionDetail, PersistentModeError>;

    readonly getSessionSummary: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionSummary | null, PersistentModeError>;

    readonly getSessionDetail: (
      sessionId: string,
    ) => Effect.Effect<PersistentSessionDetail | null, PersistentModeError>;

    readonly listSessions: (input?: {
      readonly threadId?: ThreadId | undefined;
      readonly projectId?: ProjectId | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<PersistentSessionSummary>, PersistentModeError>;

    readonly listRunnableSessions: (
      nowIso: string,
    ) => Effect.Effect<ReadonlyArray<PersistentSessionSummary>, PersistentModeError>;

    readonly hasActiveLocalOnlySessionForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, PersistentModeError>;

    /** Atomically claims or steals an expired worker lease, incrementing `lease_epoch`. */
    readonly tryAcquireLease: (input: {
      readonly sessionId: string;
      readonly workerId: string;
      readonly nowIso: string;
      readonly leaseTtlMs: number;
    }) => Effect.Effect<LeaseClaim | null, PersistentModeError>;

    /** Renews an active lease ONLY if `(lease_owner, lease_epoch)` still matches (stale worker protection). */
    readonly renewLease: (input: {
      readonly sessionId: string;
      readonly workerId: string;
      readonly leaseEpoch: number;
      readonly nowIso: string;
      readonly leaseTtlMs: number;
    }) => Effect.Effect<boolean, PersistentModeError>;

    readonly releaseLease: (input: {
      readonly sessionId: string;
      readonly workerId: string;
      readonly leaseEpoch: number;
      readonly nowIso: string;
    }) => Effect.Effect<void, PersistentModeError>;

    /** Atomically claims the next iteration under the active worker lease; prevents duplicate dispatch. */
    readonly claimNextIteration: (input: {
      readonly sessionId: string;
      readonly workerId: string;
      readonly leaseEpoch: number;
      readonly serverId: InferenceServerId;
      readonly model: string;
      readonly pacingPhase: "explore" | "converge" | "wrap_up";
      readonly nowIso: string;
    }) => Effect.Effect<PersistentIterationRecord | null, PersistentModeError>;

    /** Transactionally finalizes an iteration, writes a checkpoint, and updates session state. */
    readonly commitIterationCheckpoint: (input: {
      readonly sessionId: string;
      readonly workerId: string;
      readonly leaseEpoch: number;
      readonly iterationId: string;
      readonly iterationNumber: number;
      readonly endReason: string;
      readonly progressDelta: PersistentProgressDelta;
      readonly actionFingerprint: string;
      readonly toolCallsCount: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly inferenceDurationMs?: number | undefined;
      readonly toolDurationMs?: number | undefined;
      readonly retrievalDurationMs?: number | undefined;
      readonly verificationDurationMs?: number | undefined;
      readonly peakRssBytes?: number | undefined;
      readonly contextTelemetry?: PersistentContextTelemetry | null | undefined;
      readonly hardwareTelemetry?: PersistentHardwareTelemetry | null | undefined;
      readonly nextStatus: PersistentSessionStatus;
      readonly statusReason: string | null;
      readonly nextIterationNoProgressStreak: number;
      readonly nextObjectiveStagnationStreak: number;
      readonly nextEscalationStage: number;
      readonly deliverableHashes: Readonly<Record<string, string>>;
      readonly checkpointSummary: string;
      readonly verificationId?: string | null | undefined;
      readonly bestVerificationScore?: number | null | undefined;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentCheckpointRecord | null, PersistentModeError>;

    readonly updateSessionStatus: (input: {
      readonly sessionId: string;
      readonly status: PersistentSessionStatus;
      readonly statusReason: string | null;
      readonly nowIso: string;
      readonly expectedLease?: { readonly workerId: string; readonly leaseEpoch: number };
      readonly pausedAt?: string | null | undefined;
      readonly deadlineAt?: string | undefined;
      readonly pausedAccumulatedMs?: number | undefined;
      readonly completedAt?: string | null | undefined;
      readonly resetStagnation?: boolean | undefined;
    }) => Effect.Effect<PersistentSessionSummary | null, PersistentModeError>;

    readonly appendSteeredConstraint: (input: {
      readonly sessionId: string;
      readonly text: string;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;

    readonly extendDeadline: (input: {
      readonly sessionId: string;
      readonly extendMs: number;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentSessionSummary, PersistentModeError>;

    // Questions & Tasks
    readonly upsertQuestion: (input: {
      readonly sessionId: string;
      readonly id?: string | undefined;
      readonly question: string;
      readonly priority?: "critical" | "high" | "normal" | undefined;
      readonly status?: PersistentQuestionItem["status"] | undefined;
      readonly answerSummary?: string | null | undefined;
      readonly supportingFindingIds?: ReadonlyArray<string> | undefined;
      readonly iterationNumber: number;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentQuestionItem, PersistentModeError>;

    readonly upsertTask: (input: {
      readonly sessionId: string;
      readonly id?: string | undefined;
      readonly title: string;
      readonly description?: string | undefined;
      readonly status?: PersistentTaskRecord["status"] | undefined;
      readonly dependsOn?: ReadonlyArray<string> | undefined;
      readonly outcomeSummary?: string | null | undefined;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentTaskRecord, PersistentModeError>;

    // Sources & Passages
    readonly registerSourceWithPassages: (input: {
      readonly sessionId: string;
      readonly url: string | null;
      readonly canonicalUrl: string | null;
      readonly title: string;
      readonly sourceType: PersistentSourceRecord["sourceType"];
      readonly domain: string | null;
      readonly publishedAt: string | null;
      readonly httpStatus: number | null;
      readonly availability: PersistentSourceAvailability;
      readonly credibilityTier: PersistentSourceCredibility;
      readonly contentSha256: string | null;
      readonly contentBytes: number;
      readonly injectionFlagged: boolean;
      readonly retrievalCostMicros: number;
      readonly rawTextStored: string | null;
      readonly passages: ReadonlyArray<{
        readonly sectionHeading: string | null;
        readonly text: string;
        readonly charStart: number;
        readonly charEnd: number;
        readonly relevanceScore: number;
        readonly injectionFlagged: boolean;
      }>;
      readonly nowIso: string;
    }) => Effect.Effect<
      {
        readonly source: PersistentSourceRecord;
        readonly passages: ReadonlyArray<PersistentPassageRecord>;
        readonly isDuplicate: boolean;
      },
      PersistentModeError
    >;

    readonly listPassagesForSession: (
      sessionId: string,
      sourceKeys?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<PersistentPassageRecord>, PersistentModeError>;

    // Findings & Evidence States
    readonly recordFinding: (input: {
      readonly sessionId: string;
      readonly id?: string | undefined;
      readonly kind: PersistentFindingRecord["kind"];
      readonly criticality: "critical" | "normal";
      readonly requestedState: PersistentEvidenceState;
      /** Executors cannot self-approve to supported/corroborated; only evaluators can. */
      readonly actor: "executor" | "evaluator";
      readonly statement: string;
      readonly questionIds: ReadonlyArray<string>;
      readonly supportingSourceKeys: ReadonlyArray<string>;
      readonly supportingPassageIds: ReadonlyArray<string>;
      readonly contradictingSourceKeys: ReadonlyArray<string>;
      readonly evaluatorNote?: string | null | undefined;
      readonly evaluatedBy?: string | null | undefined;
      readonly iterationNumber: number;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentFindingRecord, PersistentModeError>;

    /** Retires/withdraws a refuted or superseded finding while preserving audit history. */
    readonly retireFinding: (input: {
      readonly sessionId: string;
      readonly id: string;
      readonly reason: string;
      readonly nowIso: string;
    }) => Effect.Effect<boolean, PersistentModeError>;

    // Verification persistence & recovery
    readonly startVerification: (input: {
      readonly sessionId: string;
      readonly iterationNumber: number;
      readonly nowIso: string;
    }) => Effect.Effect<string, PersistentModeError>;

    readonly completeVerification: (input: {
      readonly verificationId: string;
      readonly sessionId: string;
      readonly overallPassed: boolean;
      readonly aggregateScore: number | null;
      readonly hardFailReasons: ReadonlyArray<string>;
      readonly results: ReadonlyArray<PersistentVerifierResult>;
      readonly cacheHits?: number | undefined;
      readonly cacheMisses?: number | undefined;
      readonly evaluationDurationMs?: number | undefined;
      readonly dimensions?: PersistentVerificationDimensions | null | undefined;
      readonly nowIso: string;
    }) => Effect.Effect<PersistentVerificationRecord, PersistentModeError>;

    // Verdict cache (content-addressed, invalidates automatically on input/policy/model change)
    readonly getVerdictCache: (
      cacheKey: string,
      nowIso: string,
    ) => Effect.Effect<VerdictCacheEntry | null, PersistentModeError>;

    readonly putVerdictCache: (input: {
      readonly cacheKey: string;
      readonly sessionId: string;
      readonly findingCanonicalId: string;
      readonly evaluatorModel: string;
      readonly evaluatorModelVersion: string;
      readonly promptVersion: string;
      readonly policyVersion: string;
      readonly verdict: "supported" | "disputed" | "inconclusive";
      readonly rationale: string;
      readonly independence: PersistentEvaluatorIndependence;
      readonly nowIso: string;
    }) => Effect.Effect<void, PersistentModeError>;

    readonly recoverInterruptedVerifications: (
      sessionId: string,
      nowIso: string,
    ) => Effect.Effect<number, PersistentModeError>;

    readonly recoverInterruptedIterations: (
      sessionId: string,
      currentLeaseEpoch: number,
      nowIso: string,
    ) => Effect.Effect<number, PersistentModeError>;

    // Idempotent operations with unknown_outcome reconciliation
    readonly beginIdempotentOp: (input: {
      readonly id: string;
      readonly sessionId: string;
      readonly operationKind: string;
      readonly argsSha256: string;
      readonly nowIso: string;
    }) => Effect.Effect<
      { readonly existing: IdempotentOpRecord | null; readonly created: boolean },
      PersistentModeError
    >;

    readonly finishIdempotentOp: (input: {
      readonly id: string;
      readonly status: "completed" | "failed" | "reconciled";
      readonly resultJson: string | null;
      readonly reconciliationNote?: string | null | undefined;
      readonly nowIso: string;
    }) => Effect.Effect<void, PersistentModeError>;

    readonly markStartedOpsUnknownOnRecovery: (
      sessionId: string,
      nowIso: string,
    ) => Effect.Effect<ReadonlyArray<IdempotentOpRecord>, PersistentModeError>;

    readonly listUnknownOps: (
      sessionId: string,
    ) => Effect.Effect<ReadonlyArray<IdempotentOpRecord>, PersistentModeError>;

    // Stale Markdown projection tracking
    readonly getProjectionVersions: (
      sessionId: string,
    ) => Effect.Effect<
      { readonly stateVersion: number; readonly writtenVersion: number } | null,
      PersistentModeError
    >;

    readonly markProjectionWritten: (
      sessionId: string,
      writtenVersion: number,
    ) => Effect.Effect<void, PersistentModeError>;
  }
>()("@alstead/server/persistence/PersistentModeStore") {}

/** Enforces that an executor can never self-approve findings to supported or corroborated. */
export function clampEvidenceStateForActor(
  actor: "executor" | "evaluator",
  requested: PersistentEvidenceState,
  hasSourceKeys: boolean,
  hasPassageIds: boolean,
): PersistentEvidenceState {
  if (actor === "evaluator") return requested;
  if (requested === "supported" || requested === "corroborated") {
    if (hasSourceKeys && hasPassageIds) return "evidence_matched";
    if (hasSourceKeys) return "source_registered";
    return "unverified";
  }
  if (requested === "evidence_matched" && (!hasSourceKeys || !hasPassageIds)) {
    return hasSourceKeys ? "source_registered" : "unverified";
  }
  if (requested === "source_registered" && !hasSourceKeys) {
    return "unverified";
  }
  return requested;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const getSessionSummary = (sessionId: string) =>
    sql<SessionRow>`SELECT * FROM persistent_sessions WHERE id = ${sessionId} LIMIT 1`.pipe(
      Effect.map((rows) => (rows[0] ? rowToSessionSummary(rows[0]) : null)),
      Effect.mapError((cause) => mapSqlError("getSessionSummary", cause)),
    );

  const loadQuestions = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly session_id: string;
      readonly ordinal: number;
      readonly question: string;
      readonly status: string;
      readonly priority: string;
      readonly answer_summary: string | null;
      readonly supporting_finding_ids_json: string;
      readonly updated_iteration: number;
      readonly updated_at: string;
    }>`SELECT * FROM persistent_questions WHERE session_id = ${sessionId} ORDER BY ordinal ASC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentQuestionItem> =>
        rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          ordinal: r.ordinal,
          question: r.question,
          status: r.status as PersistentQuestionItem["status"],
          priority: r.priority as PersistentQuestionItem["priority"],
          answerSummary: r.answer_summary,
          supportingFindingIds: parseJson<Array<string>>(r.supporting_finding_ids_json, []),
          updatedIteration: r.updated_iteration,
          updatedAt: IsoDateTime.make(r.updated_at),
        })),
      ),
      Effect.mapError((cause) => mapSqlError("loadQuestions", cause)),
    );

  const loadTasks = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly session_id: string;
      readonly ordinal: number;
      readonly title: string;
      readonly description: string;
      readonly status: string;
      readonly depends_on_json: string;
      readonly outcome_summary: string | null;
      readonly updated_at: string;
    }>`SELECT * FROM persistent_tasks WHERE session_id = ${sessionId} ORDER BY ordinal ASC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentTaskRecord> =>
        rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          ordinal: r.ordinal,
          title: r.title,
          description: r.description,
          status: r.status as PersistentTaskRecord["status"],
          dependsOn: parseJson<Array<string>>(r.depends_on_json, []),
          outcomeSummary: r.outcome_summary,
          updatedAt: IsoDateTime.make(r.updated_at),
        })),
      ),
      Effect.mapError((cause) => mapSqlError("loadTasks", cause)),
    );

  const loadSources = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly session_id: string;
      readonly source_key: string;
      readonly url: string | null;
      readonly canonical_url: string | null;
      readonly title: string;
      readonly source_type: string;
      readonly domain: string | null;
      readonly published_at: string | null;
      readonly http_status: number | null;
      readonly availability: string;
      readonly credibility_tier: string;
      readonly content_sha256: string | null;
      readonly content_bytes: number;
      readonly duplicate_of_source_key: string | null;
      readonly injection_flagged: number;
      readonly retrieval_cost_micros: number;
      readonly retrieved_at: string;
    }>`SELECT id, session_id, source_key, url, canonical_url, title, source_type, domain, published_at, http_status, availability, credibility_tier, content_sha256, content_bytes, duplicate_of_source_key, injection_flagged, retrieval_cost_micros, retrieved_at FROM persistent_sources WHERE session_id = ${sessionId} ORDER BY retrieved_at ASC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentSourceRecord> =>
        rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          sourceKey: r.source_key,
          url: r.url,
          canonicalUrl: r.canonical_url,
          title: r.title,
          sourceType: r.source_type as PersistentSourceRecord["sourceType"],
          domain: r.domain,
          publishedAt: r.published_at,
          httpStatus: r.http_status,
          availability: r.availability as PersistentSourceAvailability,
          credibilityTier: r.credibility_tier as PersistentSourceCredibility,
          contentSha256: r.content_sha256,
          contentBytes: r.content_bytes,
          duplicateOfSourceKey: r.duplicate_of_source_key,
          injectionFlagged: r.injection_flagged === 1,
          retrievalCostMicros: r.retrieval_cost_micros,
          retrievedAt: IsoDateTime.make(r.retrieved_at),
        })),
      ),
      Effect.mapError((cause) => mapSqlError("loadSources", cause)),
    );

  const loadFindings = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly canonical_id: string;
      readonly revision_number: number;
      readonly is_current: number;
      readonly lifecycle_status: string;
      readonly parent_revision_id: string | null;
      readonly superseded_by_id: string | null;
      readonly session_id: string;
      readonly kind: string;
      readonly criticality: string;
      readonly evidence_state: string;
      readonly statement: string;
      readonly question_ids_json: string;
      readonly supporting_source_keys_json: string;
      readonly supporting_passage_ids_json: string;
      readonly contradicting_source_keys_json: string;
      readonly evaluator_note: string | null;
      readonly evaluated_by: string | null;
      readonly evaluated_at: string | null;
      readonly retired_at: string | null;
      readonly retired_reason: string | null;
      readonly created_iteration: number;
      readonly updated_iteration: number;
      readonly updated_at: string;
    }>`SELECT * FROM persistent_findings WHERE session_id = ${sessionId} ORDER BY created_iteration ASC, canonical_id ASC, revision_number ASC, id ASC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentFindingRecord> =>
        rows.map((r) => {
          const lifecycle = (r.lifecycle_status ||
            (r.retired_at !== null
              ? "retracted"
              : r.evidence_state === "disputed"
                ? "disputed"
                : "active")) as PersistentFindingLifecycleStatus;
          return {
            id: r.id,
            canonicalId: r.canonical_id || r.id,
            revisionNumber: Math.max(1, r.revision_number || 1),
            isCurrent: r.is_current === 1 && r.retired_at === null,
            lifecycleStatus: lifecycle,
            parentRevisionId: r.parent_revision_id,
            supersededById: r.superseded_by_id,
            sessionId: r.session_id,
            kind: r.kind as PersistentFindingRecord["kind"],
            criticality: r.criticality as PersistentFindingRecord["criticality"],
            evidenceState: r.evidence_state as PersistentEvidenceState,
            statement: r.statement,
            questionIds: parseJson<Array<string>>(r.question_ids_json, []),
            supportingSourceKeys: parseJson<Array<string>>(r.supporting_source_keys_json, []),
            supportingPassageIds: parseJson<Array<string>>(r.supporting_passage_ids_json, []),
            contradictingSourceKeys: parseJson<Array<string>>(r.contradicting_source_keys_json, []),
            evaluatorNote: r.evaluator_note,
            evaluatedBy: r.evaluated_by,
            evaluatedAt: r.evaluated_at ? IsoDateTime.make(r.evaluated_at) : null,
            retired: lifecycle === "retracted" || r.retired_at !== null,
            retiredReason: r.retired_reason,
            createdIteration: r.created_iteration,
            updatedIteration: r.updated_iteration,
            updatedAt: IsoDateTime.make(r.updated_at),
          };
        }),
      ),
      Effect.mapError((cause) => mapSqlError("loadFindings", cause)),
    );

  const loadIterations = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly session_id: string;
      readonly iteration_number: number;
      readonly worker_id: string | null;
      readonly lease_epoch: number;
      readonly server_id: string;
      readonly model: string;
      readonly pacing_phase: string;
      readonly end_reason: string | null;
      readonly progress_delta_json: string | null;
      readonly action_fingerprint: string | null;
      readonly tool_calls_count: number;
      readonly input_tokens: number;
      readonly output_tokens: number;
      readonly inference_duration_ms: number;
      readonly tool_duration_ms: number;
      readonly retrieval_duration_ms: number;
      readonly verification_duration_ms: number;
      readonly peak_rss_bytes: number;
      readonly context_telemetry_json: string | null;
      readonly hardware_telemetry_json: string | null;
      readonly checkpoint_id: string | null;
      readonly verification_id: string | null;
      readonly started_at: string;
      readonly completed_at: string | null;
    }>`SELECT * FROM persistent_iterations WHERE session_id = ${sessionId} ORDER BY iteration_number ASC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentIterationRecord> =>
        rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          iterationNumber: r.iteration_number,
          workerId: r.worker_id,
          leaseEpoch: r.lease_epoch,
          serverId: r.server_id as InferenceServerId,
          model: r.model,
          pacingPhase: r.pacing_phase as "explore" | "converge" | "wrap_up",
          endReason: r.end_reason,
          progressDelta: parseJson<PersistentProgressDelta | null>(r.progress_delta_json, null),
          actionFingerprint: r.action_fingerprint,
          toolCallsCount: r.tool_calls_count,
          inputTokens: r.input_tokens,
          outputTokens: r.output_tokens,
          inferenceDurationMs: r.inference_duration_ms ?? 0,
          toolDurationMs: r.tool_duration_ms ?? 0,
          retrievalDurationMs: r.retrieval_duration_ms ?? 0,
          verificationDurationMs: r.verification_duration_ms ?? 0,
          peakRssBytes: r.peak_rss_bytes ?? 0,
          contextTelemetry: parseJson<PersistentContextTelemetry | null>(
            r.context_telemetry_json,
            null,
          ),
          hardwareTelemetry: parseJson<PersistentHardwareTelemetry | null>(
            r.hardware_telemetry_json,
            null,
          ),
          checkpointId: r.checkpoint_id,
          verificationId: r.verification_id,
          startedAt: IsoDateTime.make(r.started_at),
          completedAt: r.completed_at ? IsoDateTime.make(r.completed_at) : null,
        })),
      ),
      Effect.mapError((cause) => mapSqlError("loadIterations", cause)),
    );

  const loadVerifications = (sessionId: string) =>
    sql<{
      readonly id: string;
      readonly session_id: string;
      readonly iteration_number: number;
      readonly status: string;
      readonly overall_passed: number;
      readonly aggregate_score: number | null;
      readonly hard_fail_reasons_json: string;
      readonly results_json: string;
      readonly cache_hits: number;
      readonly cache_misses: number;
      readonly evaluation_duration_ms: number;
      readonly dimensions_json: string | null;
      readonly created_at: string;
      readonly completed_at: string | null;
    }>`SELECT * FROM persistent_verifications WHERE session_id = ${sessionId} ORDER BY iteration_number DESC, created_at DESC, rowid DESC`.pipe(
      Effect.map((rows): ReadonlyArray<PersistentVerificationRecord> =>
        rows.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          iterationNumber: r.iteration_number,
          status: r.status as PersistentVerificationRecord["status"],
          overallPassed: r.overall_passed === 1,
          aggregateScore: r.aggregate_score,
          hardFailReasons: parseJson<Array<string>>(r.hard_fail_reasons_json, []),
          results: parseJson<Array<PersistentVerifierResult>>(r.results_json, []),
          cacheHits: r.cache_hits ?? 0,
          cacheMisses: r.cache_misses ?? 0,
          evaluationDurationMs: r.evaluation_duration_ms ?? 0,
          dimensions: parseJson<PersistentVerificationDimensions | null>(r.dimensions_json, null),
          createdAt: IsoDateTime.make(r.created_at),
          completedAt: r.completed_at ? IsoDateTime.make(r.completed_at) : null,
        })),
      ),
      Effect.mapError((cause) => mapSqlError("loadVerifications", cause)),
    );

  const getSessionDetail = (sessionId: string) =>
    Effect.gen(function* () {
      const session = yield* getSessionSummary(sessionId);
      if (session === null) return null;
      const [questions, tasks, sources, findings, iterations, verifications] = yield* Effect.all([
        loadQuestions(sessionId),
        loadTasks(sessionId),
        loadSources(sessionId),
        loadFindings(sessionId),
        loadIterations(sessionId),
        loadVerifications(sessionId),
      ]);
      return {
        session,
        questions,
        tasks,
        sources,
        findings,
        iterations,
        verifications,
      } satisfies PersistentSessionDetail;
    });

  const bumpProjectionVersion = (sessionId: string, nowIso: string) =>
    sql`
      UPDATE persistent_sessions
      SET projection_version = projection_version + 1,
          updated_at = ${nowIso}
      WHERE id = ${sessionId}
    `.pipe(Effect.asVoid);

  return PersistentModeStore.of({
    createSession: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO persistent_sessions (
                id, thread_id, project_id, title, task_kind, time_mode, execution_policy,
                status, status_reason, objective, acceptance_criteria_json, steered_constraints_json,
                config_json, artifact_dir, started_at, deadline_at, paused_at, paused_accumulated_ms,
                current_iteration, iteration_no_progress_streak, objective_stagnation_streak,
                escalation_stage, search_cost_micros, external_spend_micros,
                total_input_tokens, total_output_tokens, best_verification_score,
                last_checkpoint_id, projection_version, projection_written_version,
                lease_owner, lease_expires_at, lease_epoch, created_at, updated_at, completed_at
              ) VALUES (
                ${input.id}, ${input.threadId}, ${input.projectId}, ${input.title},
                ${input.taskKind}, ${input.timeMode}, ${input.executionPolicy},
                'active', NULL, ${input.objective},
                ${JSON.stringify(input.acceptanceCriteria)}, '[]',
                ${JSON.stringify(input.config)}, ${input.artifactDir},
                ${input.startedAt}, ${input.deadlineAt}, NULL, 0,
                0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, 1, 0,
                NULL, NULL, 0, ${input.startedAt}, ${input.startedAt}, NULL
              )
            `;
            for (let i = 0; i < input.initialQuestions.length; i += 1) {
              const qText = input.initialQuestions[i]!.trim();
              if (!qText) continue;
              const qId = `Q${i + 1}`;
              yield* sql`
                INSERT INTO persistent_questions (
                  id, session_id, ordinal, question, status, priority,
                  answer_summary, supporting_finding_ids_json, updated_iteration, updated_at
                ) VALUES (
                  ${`${input.id}:${qId}`}, ${input.id}, ${i + 1}, ${qText},
                  'open', 'high', NULL, '[]', 0, ${input.startedAt}
                )
              `;
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) => mapSqlError("createSession", cause)),
          Effect.andThen(getSessionDetail(input.id)),
          Effect.flatMap((detail) =>
            detail
              ? Effect.succeed(detail)
              : Effect.fail(
                  new PersistentModeError({
                    code: "internal_error",
                    message: "Created persistent session could not be reloaded.",
                  }),
                ),
          ),
        ),

    getSessionSummary,
    getSessionDetail,

    listSessions: (input) => {
      const limit = Math.min(200, Math.max(1, input?.limit ?? 50));
      const query =
        input?.threadId !== undefined
          ? sql<SessionRow>`SELECT * FROM persistent_sessions WHERE thread_id = ${input.threadId} ORDER BY updated_at DESC LIMIT ${limit}`
          : input?.projectId !== undefined
            ? sql<SessionRow>`SELECT * FROM persistent_sessions WHERE project_id = ${input.projectId} ORDER BY updated_at DESC LIMIT ${limit}`
            : sql<SessionRow>`SELECT * FROM persistent_sessions ORDER BY updated_at DESC LIMIT ${limit}`;
      return query.pipe(
        Effect.map((rows) => rows.map(rowToSessionSummary)),
        Effect.mapError((cause) => mapSqlError("listSessions", cause)),
      );
    },

    listRunnableSessions: (nowIso) =>
      sql<SessionRow>`
        SELECT * FROM persistent_sessions
        WHERE status IN ('active', 'verifying', 'wrapping_up', 'paused_provider_unavailable', 'paused_network_unavailable', 'paused_resource_pressure')
          AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
        ORDER BY updated_at ASC
      `.pipe(
        Effect.map((rows) => rows.map(rowToSessionSummary)),
        Effect.mapError((cause) => mapSqlError("listRunnableSessions", cause)),
      ),

    hasActiveLocalOnlySessionForThread: (threadId) =>
      sql<{ readonly cnt: number }>`
        SELECT COUNT(*) as cnt FROM persistent_sessions
        WHERE thread_id = ${threadId}
          AND execution_policy IN ('offline', 'local_with_web')
          AND status NOT IN ('completed', 'cancelled', 'failed', 'deadline_exceeded', 'budget_exceeded')
      `.pipe(
        Effect.map((rows) => (rows[0]?.cnt ?? 0) > 0),
        Effect.mapError((cause) => mapSqlError("hasActiveLocalOnlySessionForThread", cause)),
      ),

    tryAcquireLease: (input) => {
      const expiresAt = new Date(Date.parse(input.nowIso) + input.leaseTtlMs).toISOString();
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* sql<{
              readonly lease_owner: string | null;
              readonly lease_expires_at: string | null;
              readonly lease_epoch: number;
              readonly status: string;
            }>`
              SELECT lease_owner, lease_expires_at, lease_epoch, status
              FROM persistent_sessions
              WHERE id = ${input.sessionId}
              LIMIT 1
            `;
            const row = existing[0];
            if (!row) return null;
            if (
              row.lease_owner !== null &&
              row.lease_owner !== input.workerId &&
              row.lease_expires_at !== null &&
              row.lease_expires_at > input.nowIso
            ) {
              return null;
            }
            const nextEpoch = row.lease_epoch + 1;
            yield* sql`
              UPDATE persistent_sessions
              SET lease_owner = ${input.workerId},
                  lease_expires_at = ${expiresAt},
                  lease_epoch = ${nextEpoch},
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
                AND lease_epoch = ${row.lease_epoch}
            `;
            const verify = yield* sql<{
              readonly lease_owner: string | null;
              readonly lease_epoch: number;
            }>`
              SELECT lease_owner, lease_epoch FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            if (verify[0]?.lease_owner !== input.workerId || verify[0]?.lease_epoch !== nextEpoch) {
              return null;
            }
            return {
              sessionId: input.sessionId,
              workerId: input.workerId,
              leaseEpoch: nextEpoch,
              leaseExpiresAt: expiresAt,
            } satisfies LeaseClaim;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("tryAcquireLease", cause)));
    },

    renewLease: (input) => {
      const expiresAt = new Date(Date.parse(input.nowIso) + input.leaseTtlMs).toISOString();
      return sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE persistent_sessions
              SET lease_expires_at = ${expiresAt},
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
                AND lease_owner = ${input.workerId}
                AND lease_epoch = ${input.leaseEpoch}
            `;
            const check = yield* sql<{ readonly lease_expires_at: string | null }>`
              SELECT lease_expires_at FROM persistent_sessions
              WHERE id = ${input.sessionId}
                AND lease_owner = ${input.workerId}
                AND lease_epoch = ${input.leaseEpoch}
              LIMIT 1
            `;
            return check[0]?.lease_expires_at === expiresAt;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("renewLease", cause)));
    },

    releaseLease: (input) =>
      sql`
        UPDATE persistent_sessions
        SET lease_owner = NULL,
            lease_expires_at = NULL,
            updated_at = ${input.nowIso}
        WHERE id = ${input.sessionId}
          AND lease_owner = ${input.workerId}
          AND lease_epoch = ${input.leaseEpoch}
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => mapSqlError("releaseLease", cause)),
      ),

    claimNextIteration: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly current_iteration: number;
              readonly status: string;
              readonly lease_owner: string | null;
              readonly lease_epoch: number;
            }>`
              SELECT current_iteration, status, lease_owner, lease_epoch
              FROM persistent_sessions
              WHERE id = ${input.sessionId}
              LIMIT 1
            `;
            const session = rows[0];
            if (
              !session ||
              session.lease_owner !== input.workerId ||
              session.lease_epoch !== input.leaseEpoch ||
              (session.status !== "active" && session.status !== "wrapping_up")
            ) {
              return null;
            }
            const nextIter = session.current_iteration + 1;
            const iterId = `${input.sessionId}:iter:${nextIter}`;
            // Atomic unique insert prevents duplicate dispatch even under concurrent races
            yield* sql`
              INSERT INTO persistent_iterations (
                id, session_id, iteration_number, worker_id, lease_epoch,
                server_id, model, pacing_phase, end_reason, progress_delta_json,
                action_fingerprint, tool_calls_count, input_tokens, output_tokens,
                checkpoint_id, verification_id, started_at, completed_at
              ) VALUES (
                ${iterId}, ${input.sessionId}, ${nextIter}, ${input.workerId}, ${input.leaseEpoch},
                ${input.serverId}, ${input.model}, ${input.pacingPhase}, NULL, NULL,
                NULL, 0, 0, 0, NULL, NULL, ${input.nowIso}, NULL
              )
            `;
            yield* sql`
              UPDATE persistent_sessions
              SET current_iteration = ${nextIter},
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
                AND lease_owner = ${input.workerId}
                AND lease_epoch = ${input.leaseEpoch}
            `;
            return {
              id: iterId,
              sessionId: input.sessionId,
              iterationNumber: nextIter,
              workerId: input.workerId,
              leaseEpoch: input.leaseEpoch,
              serverId: input.serverId,
              model: input.model,
              pacingPhase: input.pacingPhase,
              endReason: null,
              progressDelta: null,
              actionFingerprint: null,
              toolCallsCount: 0,
              inputTokens: 0,
              outputTokens: 0,
              checkpointId: null,
              verificationId: null,
              startedAt: IsoDateTime.make(input.nowIso),
              completedAt: null,
            } satisfies PersistentIterationRecord;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("claimNextIteration", cause))),

    commitIterationCheckpoint: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly lease_owner: string | null;
              readonly lease_epoch: number;
              readonly projection_version: number;
              readonly best_verification_score: number | null;
            }>`
              SELECT lease_owner, lease_epoch, projection_version, best_verification_score
              FROM persistent_sessions
              WHERE id = ${input.sessionId}
              LIMIT 1
            `;
            const session = rows[0];
            // Stale worker fencing: reject commit if lease was lost/superseded
            if (
              !session ||
              session.lease_owner !== input.workerId ||
              session.lease_epoch !== input.leaseEpoch
            ) {
              return null;
            }
            const nextVersion = session.projection_version + 1;
            const checkpointId = `${input.sessionId}:cp:${input.iterationNumber}:${NodeCrypto.randomUUID().slice(0, 8)}`;
            const isTerminal =
              input.nextStatus === "completed" ||
              input.nextStatus === "cancelled" ||
              input.nextStatus === "failed" ||
              input.nextStatus === "deadline_exceeded" ||
              input.nextStatus === "budget_exceeded";
            const nextBestScore =
              input.bestVerificationScore !== undefined && input.bestVerificationScore !== null
                ? session.best_verification_score === null
                  ? input.bestVerificationScore
                  : Math.max(session.best_verification_score, input.bestVerificationScore)
                : session.best_verification_score;

            yield* sql`
              INSERT INTO persistent_checkpoints (
                id, session_id, iteration_number, state_version,
                deliverable_hashes_json, summary_text, created_at
              ) VALUES (
                ${checkpointId}, ${input.sessionId}, ${input.iterationNumber}, ${nextVersion},
                ${JSON.stringify(input.deliverableHashes)}, ${input.checkpointSummary}, ${input.nowIso}
              )
            `;
            yield* sql`
              UPDATE persistent_iterations
              SET end_reason = ${input.endReason},
                  progress_delta_json = ${JSON.stringify(input.progressDelta)},
                  action_fingerprint = ${input.actionFingerprint},
                  tool_calls_count = ${input.toolCallsCount},
                  input_tokens = ${input.inputTokens},
                  output_tokens = ${input.outputTokens},
                  inference_duration_ms = ${Math.max(0, Math.round(input.inferenceDurationMs ?? 0))},
                  tool_duration_ms = ${Math.max(0, Math.round(input.toolDurationMs ?? 0))},
                  retrieval_duration_ms = ${Math.max(0, Math.round(input.retrievalDurationMs ?? 0))},
                  verification_duration_ms = ${Math.max(0, Math.round(input.verificationDurationMs ?? 0))},
                  peak_rss_bytes = ${Math.max(0, Math.round(input.peakRssBytes ?? 0))},
                  context_telemetry_json = ${input.contextTelemetry ? JSON.stringify(input.contextTelemetry) : null},
                  hardware_telemetry_json = ${input.hardwareTelemetry ? JSON.stringify(input.hardwareTelemetry) : null},
                  checkpoint_id = ${checkpointId},
                  verification_id = ${input.verificationId ?? null},
                  completed_at = ${input.nowIso}
              WHERE id = ${input.iterationId}
            `;
            yield* sql`
              UPDATE persistent_sessions
              SET status = ${input.nextStatus},
                  status_reason = ${input.statusReason},
                  iteration_no_progress_streak = ${input.nextIterationNoProgressStreak},
                  objective_stagnation_streak = ${input.nextObjectiveStagnationStreak},
                  escalation_stage = ${input.nextEscalationStage},
                  total_input_tokens = total_input_tokens + ${input.inputTokens},
                  total_output_tokens = total_output_tokens + ${input.outputTokens},
                  best_verification_score = ${nextBestScore},
                  last_checkpoint_id = ${checkpointId},
                  projection_version = ${nextVersion},
                  updated_at = ${input.nowIso},
                  completed_at = ${isTerminal ? input.nowIso : null}
              WHERE id = ${input.sessionId}
                AND lease_owner = ${input.workerId}
                AND lease_epoch = ${input.leaseEpoch}
            `;

            return {
              id: checkpointId,
              sessionId: input.sessionId,
              iterationNumber: input.iterationNumber,
              stateVersion: nextVersion,
              deliverableHashes: input.deliverableHashes,
              summaryText: input.checkpointSummary,
              createdAt: input.nowIso,
            } satisfies PersistentCheckpointRecord;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("commitIterationCheckpoint", cause))),

    updateSessionStatus: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const currentRows = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            const current = currentRows[0];
            if (!current) return null;
            if (
              input.expectedLease !== undefined &&
              (current.lease_owner !== input.expectedLease.workerId ||
                current.lease_epoch !== input.expectedLease.leaseEpoch)
            ) {
              return null;
            }
            const nextPausedAt = input.pausedAt !== undefined ? input.pausedAt : current.paused_at;
            const nextDeadlineAt =
              input.deadlineAt !== undefined ? input.deadlineAt : current.deadline_at;
            const nextPausedAccum =
              input.pausedAccumulatedMs !== undefined
                ? input.pausedAccumulatedMs
                : current.paused_accumulated_ms;
            const nextCompletedAt =
              input.completedAt !== undefined ? input.completedAt : current.completed_at;
            const nextIterNoProgress = input.resetStagnation
              ? 0
              : current.iteration_no_progress_streak;
            const nextObjStagnation = input.resetStagnation
              ? 0
              : current.objective_stagnation_streak;
            const nextEscalationStage = input.resetStagnation ? 0 : current.escalation_stage;

            yield* sql`
              UPDATE persistent_sessions
              SET status = ${input.status},
                  status_reason = ${input.statusReason},
                  paused_at = ${nextPausedAt},
                  deadline_at = ${nextDeadlineAt},
                  paused_accumulated_ms = ${nextPausedAccum},
                  completed_at = ${nextCompletedAt},
                  iteration_no_progress_streak = ${nextIterNoProgress},
                  objective_stagnation_streak = ${nextObjStagnation},
                  escalation_stage = ${nextEscalationStage},
                  projection_version = projection_version + 1,
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
            `;
            const updated = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            return updated[0] ? rowToSessionSummary(updated[0]) : null;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("updateSessionStatus", cause))),

    appendSteeredConstraint: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            const current = rows[0];
            if (!current) {
              return yield* new PersistentModeError({
                code: "not_found",
                message: `Persistent session "${input.sessionId}" not found.`,
              });
            }
            const existing = parseJson<Array<PersistentSteeredConstraint>>(
              current.steered_constraints_json,
              [],
            );
            const next: Array<PersistentSteeredConstraint> = [
              ...existing,
              {
                id: `steer_${NodeCrypto.randomUUID().slice(0, 8)}`,
                text: input.text.trim(),
                addedAt: IsoDateTime.make(input.nowIso),
                iteration: current.current_iteration,
              },
            ];
            yield* sql`
              UPDATE persistent_sessions
              SET steered_constraints_json = ${JSON.stringify(next)},
                  projection_version = projection_version + 1,
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
            `;
            const updated = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            return rowToSessionSummary(updated[0]!);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isPersistentModeError(cause) ? cause : mapSqlError("appendSteeredConstraint", cause),
          ),
        ),

    extendDeadline: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            const current = rows[0];
            if (!current) {
              return yield* new PersistentModeError({
                code: "not_found",
                message: `Persistent session "${input.sessionId}" not found.`,
              });
            }
            const baseMs = Math.max(Date.parse(current.deadline_at), Date.parse(input.nowIso));
            const nextDeadline = new Date(baseMs + input.extendMs).toISOString();
            const nextStatus = current.status === "deadline_exceeded" ? "active" : current.status;
            yield* sql`
              UPDATE persistent_sessions
              SET deadline_at = ${nextDeadline},
                  status = ${nextStatus},
                  completed_at = ${nextStatus === "active" ? null : current.completed_at},
                  projection_version = projection_version + 1,
                  updated_at = ${input.nowIso}
              WHERE id = ${input.sessionId}
            `;
            const updated = yield* sql<SessionRow>`
              SELECT * FROM persistent_sessions WHERE id = ${input.sessionId} LIMIT 1
            `;
            return rowToSessionSummary(updated[0]!);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isPersistentModeError(cause) ? cause : mapSqlError("extendDeadline", cause),
          ),
        ),

    upsertQuestion: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const existing =
              input.id !== undefined
                ? yield* sql<{
                    readonly id: string;
                    readonly ordinal: number;
                    readonly status: string;
                    readonly priority: string;
                    readonly answer_summary: string | null;
                    readonly supporting_finding_ids_json: string;
                  }>`SELECT * FROM persistent_questions WHERE session_id = ${input.sessionId} AND id = ${input.id} LIMIT 1`
                : [];
            if (existing[0]) {
              const row = existing[0];
              const nextStatus = input.status ?? (row.status as PersistentQuestionItem["status"]);
              const nextPriority =
                input.priority ?? (row.priority as PersistentQuestionItem["priority"]);
              const nextSummary =
                input.answerSummary !== undefined ? input.answerSummary : row.answer_summary;
              const nextFindings =
                input.supportingFindingIds !== undefined
                  ? [...input.supportingFindingIds]
                  : parseJson<Array<string>>(row.supporting_finding_ids_json, []);
              yield* sql`
                UPDATE persistent_questions
                SET question = ${input.question},
                    status = ${nextStatus},
                    priority = ${nextPriority},
                    answer_summary = ${nextSummary},
                    supporting_finding_ids_json = ${JSON.stringify(nextFindings)},
                    updated_iteration = ${input.iterationNumber},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
              yield* bumpProjectionVersion(input.sessionId, input.nowIso);
              return {
                id: row.id,
                sessionId: input.sessionId,
                ordinal: row.ordinal,
                question: input.question,
                status: nextStatus,
                priority: nextPriority,
                answerSummary: nextSummary,
                supportingFindingIds: nextFindings,
                updatedIteration: input.iterationNumber,
                updatedAt: IsoDateTime.make(input.nowIso),
              } satisfies PersistentQuestionItem;
            }
            const countRows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) as cnt FROM persistent_questions WHERE session_id = ${input.sessionId}
            `;
            const ordinal = (countRows[0]?.cnt ?? 0) + 1;
            const id = input.id ?? `${input.sessionId}:Q${ordinal}`;
            const status = input.status ?? "open";
            const priority = input.priority ?? "normal";
            const findings = [...(input.supportingFindingIds ?? [])];
            yield* sql`
              INSERT INTO persistent_questions (
                id, session_id, ordinal, question, status, priority,
                answer_summary, supporting_finding_ids_json, updated_iteration, updated_at
              ) VALUES (
                ${id}, ${input.sessionId}, ${ordinal}, ${input.question}, ${status}, ${priority},
                ${input.answerSummary ?? null}, ${JSON.stringify(findings)},
                ${input.iterationNumber}, ${input.nowIso}
              )
            `;
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);
            return {
              id,
              sessionId: input.sessionId,
              ordinal,
              question: input.question,
              status,
              priority,
              answerSummary: input.answerSummary ?? null,
              supportingFindingIds: findings,
              updatedIteration: input.iterationNumber,
              updatedAt: IsoDateTime.make(input.nowIso),
            } satisfies PersistentQuestionItem;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("upsertQuestion", cause))),

    upsertTask: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const normalizedTitle = input.title.trim().toLowerCase().replace(/\s+/g, " ");
            const existingById =
              input.id !== undefined
                ? yield* sql<{
                    readonly id: string;
                    readonly ordinal: number;
                    readonly title: string;
                    readonly description: string;
                    readonly status: string;
                    readonly depends_on_json: string;
                    readonly outcome_summary: string | null;
                  }>`SELECT * FROM persistent_tasks WHERE session_id = ${input.sessionId} AND id = ${input.id} LIMIT 1`
                : [];
            const existing =
              existingById.length > 0
                ? existingById
                : (yield* sql<{
                    readonly id: string;
                    readonly ordinal: number;
                    readonly title: string;
                    readonly description: string;
                    readonly status: string;
                    readonly depends_on_json: string;
                    readonly outcome_summary: string | null;
                  }>`SELECT * FROM persistent_tasks WHERE session_id = ${input.sessionId} ORDER BY ordinal ASC`).filter(
                    (row) =>
                      row.title.trim().toLowerCase().replace(/\s+/g, " ") === normalizedTitle,
                  );
            if (existing[0]) {
              const row = existing[0];
              const nextDesc = input.description ?? row.description;
              const nextStatus = input.status ?? (row.status as PersistentTaskRecord["status"]);
              const nextDeps =
                input.dependsOn !== undefined
                  ? [...input.dependsOn]
                  : parseJson<Array<string>>(row.depends_on_json, []);
              const nextOutcome =
                input.outcomeSummary !== undefined ? input.outcomeSummary : row.outcome_summary;
              yield* sql`
                UPDATE persistent_tasks
                SET title = ${input.title},
                    description = ${nextDesc},
                    status = ${nextStatus},
                    depends_on_json = ${JSON.stringify(nextDeps)},
                    outcome_summary = ${nextOutcome},
                    updated_at = ${input.nowIso}
                WHERE id = ${row.id}
              `;
              yield* bumpProjectionVersion(input.sessionId, input.nowIso);
              return {
                id: row.id,
                sessionId: input.sessionId,
                ordinal: row.ordinal,
                title: input.title,
                description: nextDesc,
                status: nextStatus,
                dependsOn: nextDeps,
                outcomeSummary: nextOutcome,
                updatedAt: IsoDateTime.make(input.nowIso),
              } satisfies PersistentTaskRecord;
            }
            const countRows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) as cnt FROM persistent_tasks WHERE session_id = ${input.sessionId}
            `;
            const ordinal = (countRows[0]?.cnt ?? 0) + 1;
            const id = input.id ?? `${input.sessionId}:T${ordinal}`;
            const status = input.status ?? "pending";
            const deps = [...(input.dependsOn ?? [])];
            yield* sql`
              INSERT INTO persistent_tasks (
                id, session_id, ordinal, title, description, status,
                depends_on_json, outcome_summary, updated_at
              ) VALUES (
                ${id}, ${input.sessionId}, ${ordinal}, ${input.title},
                ${input.description ?? ""}, ${status}, ${JSON.stringify(deps)},
                ${input.outcomeSummary ?? null}, ${input.nowIso}
              )
            `;
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);
            return {
              id,
              sessionId: input.sessionId,
              ordinal,
              title: input.title,
              description: input.description ?? "",
              status,
              dependsOn: deps,
              outcomeSummary: input.outcomeSummary ?? null,
              updatedAt: IsoDateTime.make(input.nowIso),
            } satisfies PersistentTaskRecord;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("upsertTask", cause))),

    registerSourceWithPassages: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            // Check canonical URL or content hash deduplication
            let duplicateOfKey: string | null = null;
            if (input.canonicalUrl !== null) {
              const dupUrl = yield* sql<{ readonly source_key: string }>`
                SELECT source_key FROM persistent_sources
                WHERE session_id = ${input.sessionId} AND canonical_url = ${input.canonicalUrl}
                LIMIT 1
              `;
              if (dupUrl[0]) duplicateOfKey = dupUrl[0].source_key;
            }
            if (duplicateOfKey === null && input.contentSha256 !== null) {
              const dupHash = yield* sql<{ readonly source_key: string }>`
                SELECT source_key FROM persistent_sources
                WHERE session_id = ${input.sessionId} AND content_sha256 = ${input.contentSha256}
                LIMIT 1
              `;
              if (dupHash[0]) duplicateOfKey = dupHash[0].source_key;
            }

            if (duplicateOfKey !== null) {
              const existingRows = yield* sql<{
                readonly id: string;
                readonly session_id: string;
                readonly source_key: string;
                readonly url: string | null;
                readonly canonical_url: string | null;
                readonly title: string;
                readonly source_type: string;
                readonly domain: string | null;
                readonly published_at: string | null;
                readonly http_status: number | null;
                readonly availability: string;
                readonly credibility_tier: string;
                readonly content_sha256: string | null;
                readonly content_bytes: number;
                readonly duplicate_of_source_key: string | null;
                readonly injection_flagged: number;
                readonly retrieval_cost_micros: number;
                readonly retrieved_at: string;
              }>`
                SELECT id, session_id, source_key, url, canonical_url, title, source_type, domain, published_at, http_status, availability, credibility_tier, content_sha256, content_bytes, duplicate_of_source_key, injection_flagged, retrieval_cost_micros, retrieved_at
                FROM persistent_sources
                WHERE session_id = ${input.sessionId} AND source_key = ${duplicateOfKey}
                LIMIT 1
              `;
              const existing = existingRows[0]!;
              const existingPassages = yield* sql<{
                readonly id: string;
                readonly session_id: string;
                readonly source_key: string;
                readonly passage_index: number;
                readonly section_heading: string | null;
                readonly text: string;
                readonly char_start: number;
                readonly char_end: number;
                readonly relevance_score: number;
                readonly injection_flagged: number;
                readonly created_at: string;
              }>`
                SELECT * FROM persistent_passages
                WHERE session_id = ${input.sessionId} AND source_key = ${duplicateOfKey}
                ORDER BY passage_index ASC
              `;
              return {
                source: {
                  id: existing.id,
                  sessionId: existing.session_id,
                  sourceKey: existing.source_key,
                  url: existing.url,
                  canonicalUrl: existing.canonical_url,
                  title: existing.title,
                  sourceType: existing.source_type as PersistentSourceRecord["sourceType"],
                  domain: existing.domain,
                  publishedAt: existing.published_at,
                  httpStatus: existing.http_status,
                  availability: existing.availability as PersistentSourceAvailability,
                  credibilityTier: existing.credibility_tier as PersistentSourceCredibility,
                  contentSha256: existing.content_sha256,
                  contentBytes: existing.content_bytes,
                  duplicateOfSourceKey: existing.duplicate_of_source_key,
                  injectionFlagged: existing.injection_flagged === 1,
                  retrievalCostMicros: existing.retrieval_cost_micros,
                  retrievedAt: IsoDateTime.make(existing.retrieved_at),
                },
                passages: existingPassages.map((p) => ({
                  id: p.id,
                  sessionId: p.session_id,
                  sourceKey: p.source_key,
                  passageIndex: p.passage_index,
                  sectionHeading: p.section_heading,
                  text: p.text,
                  charStart: p.char_start,
                  charEnd: p.char_end,
                  relevanceScore: p.relevance_score,
                  injectionFlagged: p.injection_flagged === 1,
                  createdAt: IsoDateTime.make(p.created_at),
                })),
                isDuplicate: true,
              };
            }

            const countRows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) as cnt FROM persistent_sources WHERE session_id = ${input.sessionId}
            `;
            const ordinal = (countRows[0]?.cnt ?? 0) + 1;
            const sourceKey = `S${ordinal}`;
            const sourceId = `${input.sessionId}:${sourceKey}`;

            yield* sql`
              INSERT INTO persistent_sources (
                id, session_id, source_key, url, canonical_url, title, source_type,
                domain, published_at, http_status, availability, credibility_tier,
                content_sha256, content_bytes, duplicate_of_source_key, injection_flagged,
                retrieval_cost_micros, raw_text_stored, retrieved_at
              ) VALUES (
                ${sourceId}, ${input.sessionId}, ${sourceKey}, ${input.url}, ${input.canonicalUrl},
                ${input.title}, ${input.sourceType}, ${input.domain}, ${input.publishedAt},
                ${input.httpStatus}, ${input.availability}, ${input.credibilityTier},
                ${input.contentSha256}, ${input.contentBytes}, NULL,
                ${input.injectionFlagged ? 1 : 0}, ${input.retrievalCostMicros},
                ${input.rawTextStored}, ${input.nowIso}
              )
            `;

            const storedPassages: Array<PersistentPassageRecord> = [];
            for (let idx = 0; idx < input.passages.length; idx += 1) {
              const p = input.passages[idx]!;
              const pId = `${input.sessionId}:${sourceKey}:P${idx + 1}`;
              yield* sql`
                INSERT INTO persistent_passages (
                  id, session_id, source_key, passage_index, section_heading,
                  text, char_start, char_end, relevance_score, injection_flagged, created_at
                ) VALUES (
                  ${pId}, ${input.sessionId}, ${sourceKey}, ${idx + 1}, ${p.sectionHeading},
                  ${p.text}, ${p.charStart}, ${p.charEnd}, ${p.relevanceScore},
                  ${p.injectionFlagged ? 1 : 0}, ${input.nowIso}
                )
              `;
              storedPassages.push({
                id: pId,
                sessionId: input.sessionId,
                sourceKey,
                passageIndex: idx + 1,
                sectionHeading: p.sectionHeading,
                text: p.text,
                charStart: p.charStart,
                charEnd: p.charEnd,
                relevanceScore: p.relevanceScore,
                injectionFlagged: p.injectionFlagged,
                createdAt: IsoDateTime.make(input.nowIso),
              });
            }

            if (input.retrievalCostMicros > 0) {
              yield* sql`
                UPDATE persistent_sessions
                SET search_cost_micros = search_cost_micros + ${input.retrievalCostMicros}
                WHERE id = ${input.sessionId}
              `;
            }
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);

            return {
              source: {
                id: sourceId,
                sessionId: input.sessionId,
                sourceKey,
                url: input.url,
                canonicalUrl: input.canonicalUrl,
                title: input.title,
                sourceType: input.sourceType,
                domain: input.domain,
                publishedAt: input.publishedAt,
                httpStatus: input.httpStatus,
                availability: input.availability,
                credibilityTier: input.credibilityTier,
                contentSha256: input.contentSha256,
                contentBytes: input.contentBytes,
                duplicateOfSourceKey: null,
                injectionFlagged: input.injectionFlagged,
                retrievalCostMicros: input.retrievalCostMicros,
                retrievedAt: IsoDateTime.make(input.nowIso),
              },
              passages: storedPassages,
              isDuplicate: false,
            };
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("registerSourceWithPassages", cause))),

    listPassagesForSession: (sessionId, sourceKeys) =>
      sql<{
        readonly id: string;
        readonly session_id: string;
        readonly source_key: string;
        readonly passage_index: number;
        readonly section_heading: string | null;
        readonly text: string;
        readonly char_start: number;
        readonly char_end: number;
        readonly relevance_score: number;
        readonly injection_flagged: number;
        readonly created_at: string;
      }>`SELECT * FROM persistent_passages WHERE session_id = ${sessionId} ORDER BY source_key ASC, passage_index ASC`.pipe(
        Effect.map((rows): ReadonlyArray<PersistentPassageRecord> => {
          const allowed = sourceKeys ? new Set(sourceKeys) : null;
          return rows
            .filter((r) => allowed === null || allowed.has(r.source_key))
            .map((p) => ({
              id: p.id,
              sessionId: p.session_id,
              sourceKey: p.source_key,
              passageIndex: p.passage_index,
              sectionHeading: p.section_heading,
              text: p.text,
              charStart: p.char_start,
              charEnd: p.char_end,
              relevanceScore: p.relevance_score,
              injectionFlagged: p.injection_flagged === 1,
              createdAt: IsoDateTime.make(p.created_at),
            }));
        }),
        Effect.mapError((cause) => mapSqlError("listPassagesForSession", cause)),
      ),

    recordFinding: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const clampedState = clampEvidenceStateForActor(
              input.actor,
              input.requestedState,
              input.supportingSourceKeys.length > 0,
              input.supportingPassageIds.length > 0,
            );

            // 1. Evaluator updates ONLY the evaluation receipt & lifecycle status on an existing revision
            if (input.actor === "evaluator" && input.id !== undefined) {
              const targetRows = yield* sql<{
                readonly id: string;
                readonly canonical_id: string;
                readonly revision_number: number;
                readonly parent_revision_id: string | null;
                readonly created_iteration: number;
              }>`
                SELECT id, canonical_id, revision_number, parent_revision_id, created_iteration
                FROM persistent_findings
                WHERE session_id = ${input.sessionId} AND id = ${input.id}
                LIMIT 1
              `;
              const target = targetRows[0];
              if (target) {
                // Determine if this canonical finding had a prior disputed/inconclusive revision
                const priorDisputed = yield* sql<{ readonly cnt: number }>`
                  SELECT COUNT(*) as cnt FROM persistent_findings
                  WHERE session_id = ${input.sessionId}
                    AND canonical_id = ${target.canonical_id}
                    AND revision_number < ${target.revision_number}
                    AND (evidence_state IN ('disputed', 'inconclusive') OR lifecycle_status = 'disputed')
                `;
                const nextLifecycle: PersistentFindingLifecycleStatus =
                  clampedState === "disputed"
                    ? "disputed"
                    : (clampedState === "supported" || clampedState === "corroborated") &&
                        (priorDisputed[0]?.cnt ?? 0) > 0
                      ? "resolved"
                      : "active";

                yield* sql`
                  UPDATE persistent_findings
                  SET evidence_state = ${clampedState},
                      lifecycle_status = ${nextLifecycle},
                      evaluator_note = ${input.evaluatorNote ?? null},
                      evaluated_by = ${input.evaluatedBy ?? null},
                      evaluated_at = ${input.nowIso},
                      updated_iteration = ${input.iterationNumber},
                      updated_at = ${input.nowIso}
                  WHERE id = ${target.id}
                `;
                yield* bumpProjectionVersion(input.sessionId, input.nowIso);
                return {
                  id: target.id,
                  canonicalId: target.canonical_id || target.id,
                  revisionNumber: Math.max(1, target.revision_number || 1),
                  isCurrent: true,
                  lifecycleStatus: nextLifecycle,
                  parentRevisionId: target.parent_revision_id,
                  supersededById: null,
                  sessionId: input.sessionId,
                  kind: input.kind,
                  criticality: input.criticality,
                  evidenceState: clampedState,
                  statement: input.statement,
                  questionIds: [...input.questionIds],
                  supportingSourceKeys: [...input.supportingSourceKeys],
                  supportingPassageIds: [...input.supportingPassageIds],
                  contradictingSourceKeys: [...input.contradictingSourceKeys],
                  evaluatorNote: input.evaluatorNote ?? null,
                  evaluatedBy: input.evaluatedBy ?? null,
                  evaluatedAt: IsoDateTime.make(input.nowIso),
                  retired: false,
                  retiredReason: null,
                  createdIteration: target.created_iteration,
                  updatedIteration: input.iterationNumber,
                  updatedAt: IsoDateTime.make(input.nowIso),
                } satisfies PersistentFindingRecord;
              }
            }

            // 2. Executor path: stable canonical finding identity + immutable revision history + anti-bypass
            const allRows = yield* sql<{
              readonly id: string;
              readonly canonical_id: string;
              readonly revision_number: number;
              readonly is_current: number;
              readonly lifecycle_status: string;
              readonly parent_revision_id: string | null;
              readonly superseded_by_id: string | null;
              readonly kind: string;
              readonly criticality: string;
              readonly evidence_state: string;
              readonly statement: string;
              readonly question_ids_json: string;
              readonly supporting_source_keys_json: string;
              readonly supporting_passage_ids_json: string;
              readonly contradicting_source_keys_json: string;
              readonly evaluator_note: string | null;
              readonly evaluated_by: string | null;
              readonly evaluated_at: string | null;
              readonly retired_at: string | null;
              readonly retired_reason: string | null;
              readonly created_iteration: number;
              readonly updated_iteration: number;
              readonly updated_at: string;
            }>`
              SELECT * FROM persistent_findings
              WHERE session_id = ${input.sessionId}
              ORDER BY revision_number DESC, id ASC
            `;

            const candidateCanonical =
              input.id !== undefined && input.id.trim().length > 0
                ? normalizeCanonicalFindingId(input.id)
                : undefined;

            const currentRows = allRows.filter((r) => r.is_current === 1 && r.retired_at === null);
            const matchedCurrent =
              // (a) Direct id or canonical_id match (handles `f4_v5`, `f4@r2`, `f4`)
              (candidateCanonical !== undefined
                ? currentRows.find(
                    (r) =>
                      r.id === input.id ||
                      r.canonical_id === candidateCanonical ||
                      normalizeCanonicalFindingId(r.id) === candidateCanonical,
                  )
                : undefined) ??
              // (b) Semantic near-duplicate match against ANY current revision (prevents versioned ID churn!)
              currentRows.find(
                (r) =>
                  (r.kind === input.kind ||
                    (r.kind === "finding" && r.lifecycle_status === "disputed")) &&
                  areStatementsNearDuplicate(r.statement, input.statement),
              );

            if (matchedCurrent) {
              const prevSources = parseJson<Array<string>>(
                matchedCurrent.supporting_source_keys_json,
                [],
              );
              const prevPassages = parseJson<Array<string>>(
                matchedCurrent.supporting_passage_ids_json,
                [],
              );
              const prevContra = parseJson<Array<string>>(
                matchedCurrent.contradicting_source_keys_json,
                [],
              );
              const sameContent =
                matchedCurrent.kind === input.kind &&
                matchedCurrent.statement.trim().toLowerCase().replace(/\s+/g, " ") ===
                  input.statement.trim().toLowerCase().replace(/\s+/g, " ") &&
                sortedArraysEqual(prevSources, input.supportingSourceKeys) &&
                sortedArraysEqual(prevPassages, input.supportingPassageIds) &&
                sortedArraysEqual(prevContra, input.contradictingSourceKeys);

              // Idempotent no-op: do not churn revisions or wipe evaluation receipts for identical claims
              if (sameContent) {
                return {
                  id: matchedCurrent.id,
                  canonicalId: matchedCurrent.canonical_id || matchedCurrent.id,
                  revisionNumber: Math.max(1, matchedCurrent.revision_number || 1),
                  isCurrent: true,
                  lifecycleStatus: (matchedCurrent.lifecycle_status ||
                    "active") as PersistentFindingLifecycleStatus,
                  parentRevisionId: matchedCurrent.parent_revision_id,
                  supersededById: matchedCurrent.superseded_by_id,
                  sessionId: input.sessionId,
                  kind: matchedCurrent.kind as PersistentFindingRecord["kind"],
                  criticality: matchedCurrent.criticality as PersistentFindingRecord["criticality"],
                  evidenceState: matchedCurrent.evidence_state as PersistentEvidenceState,
                  statement: matchedCurrent.statement,
                  questionIds: parseJson<Array<string>>(matchedCurrent.question_ids_json, []),
                  supportingSourceKeys: prevSources,
                  supportingPassageIds: prevPassages,
                  contradictingSourceKeys: prevContra,
                  evaluatorNote: matchedCurrent.evaluator_note,
                  evaluatedBy: matchedCurrent.evaluated_by,
                  evaluatedAt: matchedCurrent.evaluated_at
                    ? IsoDateTime.make(matchedCurrent.evaluated_at)
                    : null,
                  retired: false,
                  retiredReason: null,
                  createdIteration: matchedCurrent.created_iteration,
                  updatedIteration: matchedCurrent.updated_iteration,
                  updatedAt: IsoDateTime.make(matchedCurrent.updated_at),
                } satisfies PersistentFindingRecord;
              }

              // Anti-bypass: executor cannot silently reclassify a disputed factual finding to
              // assumption/inference with a superficially identical statement!
              if (
                matchedCurrent.kind === "finding" &&
                (matchedCurrent.lifecycle_status === "disputed" ||
                  matchedCurrent.evidence_state === "disputed") &&
                input.kind !== "finding" &&
                areStatementsNearDuplicate(matchedCurrent.statement, input.statement)
              ) {
                return yield* new PersistentModeError({
                  code: "policy_violation",
                  message: `Cannot bypass verification by reclassifying disputed finding ${matchedCurrent.canonical_id} to '${input.kind}' without materially revising the claim and updating deliverables.`,
                });
              }

              // Create NEW immutable revision row; supersede prior row while preserving its receipts forever!
              const canonicalId = matchedCurrent.canonical_id || matchedCurrent.id;
              const maxRev = allRows
                .filter((r) => (r.canonical_id || r.id) === canonicalId)
                .reduce((acc, r) => Math.max(acc, r.revision_number || 1), 1);
              const nextRev = maxRev + 1;
              const newId = `${canonicalId}@r${nextRev}`;

              yield* sql`
                UPDATE persistent_findings
                SET is_current = 0,
                    lifecycle_status = 'superseded',
                    superseded_by_id = ${newId},
                    updated_at = ${input.nowIso}
                WHERE id = ${matchedCurrent.id}
              `;

              yield* sql`
                INSERT INTO persistent_findings (
                  id, canonical_id, revision_number, is_current, lifecycle_status,
                  parent_revision_id, superseded_by_id,
                  session_id, kind, criticality, evidence_state, statement,
                  question_ids_json, supporting_source_keys_json, supporting_passage_ids_json,
                  contradicting_source_keys_json, evaluator_note, evaluated_by, evaluated_at,
                  retired_at, retired_reason, created_iteration, updated_iteration, updated_at
                ) VALUES (
                  ${newId}, ${canonicalId}, ${nextRev}, 1, 'active',
                  ${matchedCurrent.id}, NULL,
                  ${input.sessionId}, ${input.kind}, ${input.criticality}, ${clampedState},
                  ${input.statement}, ${JSON.stringify(input.questionIds)},
                  ${JSON.stringify(input.supportingSourceKeys)},
                  ${JSON.stringify(input.supportingPassageIds)},
                  ${JSON.stringify(input.contradictingSourceKeys)},
                  NULL, NULL, NULL,
                  NULL, NULL,
                  ${matchedCurrent.created_iteration}, ${input.iterationNumber}, ${input.nowIso}
                )
              `;
              yield* bumpProjectionVersion(input.sessionId, input.nowIso);
              return {
                id: newId,
                canonicalId,
                revisionNumber: nextRev,
                isCurrent: true,
                lifecycleStatus: "active",
                parentRevisionId: matchedCurrent.id,
                supersededById: null,
                sessionId: input.sessionId,
                kind: input.kind,
                criticality: input.criticality,
                evidenceState: clampedState,
                statement: input.statement,
                questionIds: [...input.questionIds],
                supportingSourceKeys: [...input.supportingSourceKeys],
                supportingPassageIds: [...input.supportingPassageIds],
                contradictingSourceKeys: [...input.contradictingSourceKeys],
                evaluatorNote: null,
                evaluatedBy: null,
                evaluatedAt: null,
                retired: false,
                retiredReason: null,
                createdIteration: matchedCurrent.created_iteration,
                updatedIteration: input.iterationNumber,
                updatedAt: IsoDateTime.make(input.nowIso),
              } satisfies PersistentFindingRecord;
            }

            // Brand-new canonical finding (revision 1)
            const distinctCanonicals = new Set(allRows.map((r) => r.canonical_id || r.id));
            let canonicalId =
              candidateCanonical ?? `${input.sessionId}:F${distinctCanonicals.size + 1}`;
            // Avoid colliding with an already-retracted canonical id by creating next revision under it
            const historicalSameCanonical = allRows.filter(
              (r) => (r.canonical_id || r.id) === canonicalId,
            );
            const nextRev =
              historicalSameCanonical.length > 0
                ? historicalSameCanonical.reduce(
                    (acc, r) => Math.max(acc, r.revision_number || 1),
                    1,
                  ) + 1
                : 1;
            const id =
              nextRev === 1 && !allRows.some((r) => r.id === canonicalId)
                ? `${canonicalId}@r1`
                : `${canonicalId}@r${nextRev}`;
            const parentId = historicalSameCanonical[0]?.id ?? null;

            yield* sql`
              INSERT INTO persistent_findings (
                id, canonical_id, revision_number, is_current, lifecycle_status,
                parent_revision_id, superseded_by_id,
                session_id, kind, criticality, evidence_state, statement,
                question_ids_json, supporting_source_keys_json, supporting_passage_ids_json,
                contradicting_source_keys_json, evaluator_note, evaluated_by, evaluated_at,
                retired_at, retired_reason, created_iteration, updated_iteration, updated_at
              ) VALUES (
                ${id}, ${canonicalId}, ${nextRev}, 1, 'active',
                ${parentId}, NULL,
                ${input.sessionId}, ${input.kind}, ${input.criticality}, ${clampedState},
                ${input.statement}, ${JSON.stringify(input.questionIds)},
                ${JSON.stringify(input.supportingSourceKeys)},
                ${JSON.stringify(input.supportingPassageIds)},
                ${JSON.stringify(input.contradictingSourceKeys)},
                ${input.actor === "evaluator" ? (input.evaluatorNote ?? null) : null},
                ${input.actor === "evaluator" ? (input.evaluatedBy ?? null) : null},
                ${input.actor === "evaluator" ? input.nowIso : null},
                NULL, NULL,
                ${input.iterationNumber}, ${input.iterationNumber}, ${input.nowIso}
              )
            `;
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);
            return {
              id,
              canonicalId,
              revisionNumber: nextRev,
              isCurrent: true,
              lifecycleStatus: "active",
              parentRevisionId: parentId,
              supersededById: null,
              sessionId: input.sessionId,
              kind: input.kind,
              criticality: input.criticality,
              evidenceState: clampedState,
              statement: input.statement,
              questionIds: [...input.questionIds],
              supportingSourceKeys: [...input.supportingSourceKeys],
              supportingPassageIds: [...input.supportingPassageIds],
              contradictingSourceKeys: [...input.contradictingSourceKeys],
              evaluatorNote: input.actor === "evaluator" ? (input.evaluatorNote ?? null) : null,
              evaluatedBy: input.actor === "evaluator" ? (input.evaluatedBy ?? null) : null,
              evaluatedAt: input.actor === "evaluator" ? IsoDateTime.make(input.nowIso) : null,
              retired: false,
              retiredReason: null,
              createdIteration: input.iterationNumber,
              updatedIteration: input.iterationNumber,
              updatedAt: IsoDateTime.make(input.nowIso),
            } satisfies PersistentFindingRecord;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("recordFinding", cause))),

    retireFinding: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const normCanon = normalizeCanonicalFindingId(input.id);
            const existing = yield* sql<{
              readonly id: string;
              readonly kind: string;
              readonly canonical_id: string;
            }>`
              SELECT id, kind, canonical_id FROM persistent_findings
              WHERE session_id = ${input.sessionId}
                AND is_current = 1
                AND (id = ${input.id} OR canonical_id = ${normCanon})
              LIMIT 1
            `;
            const target = existing[0];
            if (!target) return false;
            if (target.kind === "contradiction") {
              return yield* new PersistentModeError({
                code: "policy_violation",
                message: `Cannot retract contradiction ${target.canonical_id}: material counter-evidence must remain visible in the audit record.`,
              });
            }
            yield* sql`
              UPDATE persistent_findings
              SET is_current = 0,
                  lifecycle_status = 'retracted',
                  retired_at = ${input.nowIso},
                  retired_reason = ${input.reason},
                  updated_at = ${input.nowIso}
              WHERE id = ${target.id}
            `;
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);
            return true;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("retireFinding", cause))),

    startVerification: (input) => {
      const id = `${input.sessionId}:ver:${input.iterationNumber}:${NodeCrypto.randomUUID().slice(0, 8)}`;
      return sql`
        INSERT INTO persistent_verifications (
          id, session_id, iteration_number, status, overall_passed,
          aggregate_score, hard_fail_reasons_json, results_json,
          cache_hits, cache_misses, evaluation_duration_ms,
          created_at, completed_at
        ) VALUES (
          ${id}, ${input.sessionId}, ${input.iterationNumber}, 'in_progress', 0,
          NULL, '[]', '[]',
          0, 0, 0,
          ${input.nowIso}, NULL
        )
      `.pipe(
        Effect.as(id),
        Effect.mapError((cause) => mapSqlError("startVerification", cause)),
      );
    },

    completeVerification: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const hits = Math.max(0, Math.round(input.cacheHits ?? 0));
            const misses = Math.max(0, Math.round(input.cacheMisses ?? 0));
            const evalMs = Math.max(0, Math.round(input.evaluationDurationMs ?? 0));
            yield* sql`
              UPDATE persistent_verifications
              SET status = 'completed',
                  overall_passed = ${input.overallPassed ? 1 : 0},
                  aggregate_score = ${input.aggregateScore},
                  hard_fail_reasons_json = ${JSON.stringify(input.hardFailReasons)},
                  results_json = ${JSON.stringify(input.results)},
                  cache_hits = ${hits},
                  cache_misses = ${misses},
                  evaluation_duration_ms = ${evalMs},
                  dimensions_json = ${input.dimensions ? JSON.stringify(input.dimensions) : null},
                  completed_at = ${input.nowIso}
              WHERE id = ${input.verificationId}
            `;
            yield* bumpProjectionVersion(input.sessionId, input.nowIso);
            const rows = yield* sql<{
              readonly id: string;
              readonly session_id: string;
              readonly iteration_number: number;
              readonly created_at: string;
            }>`SELECT id, session_id, iteration_number, created_at FROM persistent_verifications WHERE id = ${input.verificationId} LIMIT 1`;
            const r = rows[0]!;
            return {
              id: r.id,
              sessionId: r.session_id,
              iterationNumber: r.iteration_number,
              status: "completed",
              overallPassed: input.overallPassed,
              aggregateScore: input.aggregateScore,
              hardFailReasons: [...input.hardFailReasons],
              results: [...input.results],
              cacheHits: hits,
              cacheMisses: misses,
              evaluationDurationMs: evalMs,
              dimensions: input.dimensions ?? null,
              createdAt: IsoDateTime.make(r.created_at),
              completedAt: IsoDateTime.make(input.nowIso),
            } satisfies PersistentVerificationRecord;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("completeVerification", cause))),

    getVerdictCache: (cacheKey, nowIso) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly cache_key: string;
              readonly session_id: string;
              readonly finding_canonical_id: string;
              readonly evaluator_model: string;
              readonly evaluator_model_version: string;
              readonly prompt_version: string;
              readonly policy_version: string;
              readonly verdict: string;
              readonly rationale: string;
              readonly independence: string;
              readonly hit_count: number;
              readonly created_at: string;
              readonly last_hit_at: string;
            }>`
              SELECT * FROM persistent_verdict_cache
              WHERE cache_key = ${cacheKey}
              LIMIT 1
            `;
            const row = rows[0];
            if (!row) return null;
            yield* sql`
              UPDATE persistent_verdict_cache
              SET hit_count = hit_count + 1,
                  last_hit_at = ${nowIso}
              WHERE cache_key = ${cacheKey}
            `;
            return {
              cacheKey: row.cache_key,
              sessionId: row.session_id,
              findingCanonicalId: row.finding_canonical_id,
              evaluatorModel: row.evaluator_model,
              evaluatorModelVersion: row.evaluator_model_version,
              promptVersion: row.prompt_version,
              policyVersion: row.policy_version,
              verdict: row.verdict as VerdictCacheEntry["verdict"],
              rationale: row.rationale,
              independence: row.independence as PersistentEvaluatorIndependence,
              hitCount: row.hit_count + 1,
              createdAt: row.created_at,
              lastHitAt: nowIso,
            } satisfies VerdictCacheEntry;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("getVerdictCache", cause))),

    putVerdictCache: (input) =>
      sql`
        INSERT INTO persistent_verdict_cache (
          cache_key, session_id, finding_canonical_id,
          evaluator_model, evaluator_model_version, prompt_version, policy_version,
          verdict, rationale, independence, hit_count, created_at, last_hit_at
        ) VALUES (
          ${input.cacheKey}, ${input.sessionId}, ${input.findingCanonicalId},
          ${input.evaluatorModel}, ${input.evaluatorModelVersion},
          ${input.promptVersion}, ${input.policyVersion},
          ${input.verdict}, ${input.rationale}, ${input.independence},
          0, ${input.nowIso}, ${input.nowIso}
        )
        ON CONFLICT(cache_key) DO UPDATE SET
          verdict = excluded.verdict,
          rationale = excluded.rationale,
          independence = excluded.independence,
          last_hit_at = excluded.last_hit_at
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => mapSqlError("putVerdictCache", cause)),
      ),

    recoverInterruptedVerifications: (sessionId, nowIso) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const stuck = yield* sql<{ readonly id: string }>`
              SELECT id FROM persistent_verifications
              WHERE session_id = ${sessionId} AND status = 'in_progress'
            `;
            if (stuck.length === 0) return 0;
            yield* sql`
              UPDATE persistent_verifications
              SET status = 'interrupted',
                  completed_at = ${nowIso}
              WHERE session_id = ${sessionId} AND status = 'in_progress'
            `;
            return stuck.length;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("recoverInterruptedVerifications", cause))),

    recoverInterruptedIterations: (sessionId, currentLeaseEpoch, nowIso) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const stuck = yield* sql<{ readonly id: string }>`
              SELECT id FROM persistent_iterations
              WHERE session_id = ${sessionId}
                AND completed_at IS NULL
                AND lease_epoch < ${currentLeaseEpoch}
            `;
            if (stuck.length === 0) return 0;
            yield* sql`
              UPDATE persistent_iterations
              SET end_reason = 'interrupted_by_crash',
                  completed_at = ${nowIso}
              WHERE session_id = ${sessionId}
                AND completed_at IS NULL
                AND lease_epoch < ${currentLeaseEpoch}
            `;
            return stuck.length;
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("recoverInterruptedIterations", cause))),

    beginIdempotentOp: (input) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly id: string;
              readonly session_id: string;
              readonly operation_kind: string;
              readonly args_sha256: string;
              readonly status: string;
              readonly result_json: string | null;
              readonly reconciliation_note: string | null;
              readonly created_at: string;
              readonly updated_at: string;
            }>`SELECT * FROM persistent_idempotent_ops WHERE id = ${input.id} LIMIT 1`;
            if (rows[0]) {
              const r = rows[0];
              return {
                existing: {
                  id: r.id,
                  sessionId: r.session_id,
                  operationKind: r.operation_kind,
                  argsSha256: r.args_sha256,
                  status: r.status as IdempotentOpRecord["status"],
                  resultJson: r.result_json,
                  reconciliationNote: r.reconciliation_note,
                  createdAt: r.created_at,
                  updatedAt: r.updated_at,
                },
                created: false,
              };
            }
            yield* sql`
              INSERT INTO persistent_idempotent_ops (
                id, session_id, operation_kind, args_sha256, status,
                result_json, reconciliation_note, created_at, updated_at
              ) VALUES (
                ${input.id}, ${input.sessionId}, ${input.operationKind}, ${input.argsSha256},
                'started', NULL, NULL, ${input.nowIso}, ${input.nowIso}
              )
            `;
            return { existing: null, created: true };
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("beginIdempotentOp", cause))),

    finishIdempotentOp: (input) =>
      sql`
        UPDATE persistent_idempotent_ops
        SET status = ${input.status},
            result_json = ${input.resultJson},
            reconciliation_note = ${input.reconciliationNote ?? null},
            updated_at = ${input.nowIso}
        WHERE id = ${input.id}
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => mapSqlError("finishIdempotentOp", cause)),
      ),

    markStartedOpsUnknownOnRecovery: (sessionId, nowIso) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const started = yield* sql<{
              readonly id: string;
              readonly session_id: string;
              readonly operation_kind: string;
              readonly args_sha256: string;
              readonly result_json: string | null;
              readonly reconciliation_note: string | null;
              readonly created_at: string;
            }>`
              SELECT id, session_id, operation_kind, args_sha256, result_json, reconciliation_note, created_at
              FROM persistent_idempotent_ops
              WHERE session_id = ${sessionId} AND status = 'started'
            `;
            if (started.length === 0) return [] as ReadonlyArray<IdempotentOpRecord>;
            yield* sql`
              UPDATE persistent_idempotent_ops
              SET status = 'unknown_outcome',
                  reconciliation_note = 'Worker interrupted before operation completion was recorded; requires reconciliation before retry.',
                  updated_at = ${nowIso}
              WHERE session_id = ${sessionId} AND status = 'started'
            `;
            return started.map((r) => ({
              id: r.id,
              sessionId: r.session_id,
              operationKind: r.operation_kind,
              argsSha256: r.args_sha256,
              status: "unknown_outcome" as const,
              resultJson: r.result_json,
              reconciliationNote:
                "Worker interrupted before operation completion was recorded; requires reconciliation before retry.",
              createdAt: r.created_at,
              updatedAt: nowIso,
            }));
          }),
        )
        .pipe(Effect.mapError((cause) => mapSqlError("markStartedOpsUnknownOnRecovery", cause))),

    listUnknownOps: (sessionId) =>
      sql<{
        readonly id: string;
        readonly session_id: string;
        readonly operation_kind: string;
        readonly args_sha256: string;
        readonly status: string;
        readonly result_json: string | null;
        readonly reconciliation_note: string | null;
        readonly created_at: string;
        readonly updated_at: string;
      }>`
        SELECT * FROM persistent_idempotent_ops
        WHERE session_id = ${sessionId} AND status = 'unknown_outcome'
        ORDER BY created_at ASC
      `.pipe(
        Effect.map((rows): ReadonlyArray<IdempotentOpRecord> =>
          rows.map((r) => ({
            id: r.id,
            sessionId: r.session_id,
            operationKind: r.operation_kind,
            argsSha256: r.args_sha256,
            status: "unknown_outcome",
            resultJson: r.result_json,
            reconciliationNote: r.reconciliation_note,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          })),
        ),
        Effect.mapError((cause) => mapSqlError("listUnknownOps", cause)),
      ),

    getProjectionVersions: (sessionId) =>
      sql<{ readonly projection_version: number; readonly projection_written_version: number }>`
        SELECT projection_version, projection_written_version
        FROM persistent_sessions
        WHERE id = ${sessionId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) =>
          rows[0]
            ? {
                stateVersion: rows[0].projection_version,
                writtenVersion: rows[0].projection_written_version,
              }
            : null,
        ),
        Effect.mapError((cause) => mapSqlError("getProjectionVersions", cause)),
      ),

    markProjectionWritten: (sessionId, writtenVersion) =>
      sql`
        UPDATE persistent_sessions
        SET projection_written_version = MAX(projection_written_version, ${writtenVersion})
        WHERE id = ${sessionId}
      `.pipe(
        Effect.asVoid,
        Effect.mapError((cause) => mapSqlError("markProjectionWritten", cause)),
      ),
  });
});

export const layer = Layer.effect(PersistentModeStore, make);
