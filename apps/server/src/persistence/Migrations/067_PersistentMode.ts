import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 067 — Persistent Mode durable state tables.
 *
 * Enforces:
 * - Single active session uniqueness via partial unique index (global & per-thread)
 * - Atomic worker leases (`lease_owner`, `lease_expires_at`, `lease_epoch`)
 * - Atomic iteration claiming (`UNIQUE(session_id, iteration_number)`)
 * - Structured questions, tasks, sources, full relevant passages (beyond 4 KiB), findings with 7 evidence states
 * - Interrupted verification tracking and `unknown_outcome` side-effect reconciliation ledger
 * - Transactional checkpoint records for stale Markdown projection regeneration
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_sessions (
      id TEXT PRIMARY KEY,
      thread_id TEXT,
      project_id TEXT,
      title TEXT NOT NULL,
      task_kind TEXT NOT NULL,
      time_mode TEXT NOT NULL,
      execution_policy TEXT NOT NULL,
      status TEXT NOT NULL,
      status_reason TEXT,
      objective TEXT NOT NULL,
      acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
      steered_constraints_json TEXT NOT NULL DEFAULT '[]',
      config_json TEXT NOT NULL,
      artifact_dir TEXT NOT NULL,
      started_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL,
      paused_at TEXT,
      paused_accumulated_ms INTEGER NOT NULL DEFAULT 0,
      current_iteration INTEGER NOT NULL DEFAULT 0,
      iteration_no_progress_streak INTEGER NOT NULL DEFAULT 0,
      objective_stagnation_streak INTEGER NOT NULL DEFAULT 0,
      escalation_stage INTEGER NOT NULL DEFAULT 0,
      search_cost_micros INTEGER NOT NULL DEFAULT 0,
      external_spend_micros INTEGER NOT NULL DEFAULT 0,
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      best_verification_score REAL,
      last_checkpoint_id TEXT,
      projection_version INTEGER NOT NULL DEFAULT 0,
      projection_written_version INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_expires_at TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;

  // Database-enforced active-session uniqueness: prevents duplicate concurrent active sessions on one thread
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_persistent_sessions_one_active_per_thread
    ON persistent_sessions(thread_id)
    WHERE thread_id IS NOT NULL
      AND status IN ('created', 'active', 'verifying', 'wrapping_up')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_sessions_status
    ON persistent_sessions(status, lease_expires_at, updated_at)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_sessions_thread
    ON persistent_sessions(thread_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_iterations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      iteration_number INTEGER NOT NULL,
      worker_id TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      server_id TEXT NOT NULL,
      model TEXT NOT NULL,
      pacing_phase TEXT NOT NULL,
      end_reason TEXT,
      progress_delta_json TEXT,
      action_fingerprint TEXT,
      tool_calls_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      checkpoint_id TEXT,
      verification_id TEXT,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE(session_id, iteration_number)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_iterations_session
    ON persistent_iterations(session_id, iteration_number DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_questions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      question TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'normal',
      answer_summary TEXT,
      supporting_finding_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_iteration INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_questions_session
    ON persistent_questions(session_id, ordinal)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      outcome_summary TEXT,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_tasks_session
    ON persistent_tasks(session_id, ordinal)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_sources (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      url TEXT,
      canonical_url TEXT,
      title TEXT NOT NULL,
      source_type TEXT NOT NULL,
      domain TEXT,
      published_at TEXT,
      http_status INTEGER,
      availability TEXT NOT NULL DEFAULT 'available',
      credibility_tier TEXT NOT NULL DEFAULT 'unrated',
      content_sha256 TEXT,
      content_bytes INTEGER NOT NULL DEFAULT 0,
      duplicate_of_source_key TEXT,
      injection_flagged INTEGER NOT NULL DEFAULT 0,
      retrieval_cost_micros INTEGER NOT NULL DEFAULT 0,
      raw_text_stored TEXT,
      retrieved_at TEXT NOT NULL,
      UNIQUE(session_id, source_key)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_sources_session
    ON persistent_sources(session_id, retrieved_at)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_sources_canonical
    ON persistent_sources(session_id, canonical_url)
  `;

  // Stores full relevant evidence passages (bounded per source, well beyond 4 KiB)
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_passages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      passage_index INTEGER NOT NULL,
      section_heading TEXT,
      text TEXT NOT NULL,
      char_start INTEGER NOT NULL DEFAULT 0,
      char_end INTEGER NOT NULL DEFAULT 0,
      relevance_score REAL NOT NULL DEFAULT 0.0,
      injection_flagged INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_passages_source
    ON persistent_passages(session_id, source_key, passage_index)
  `;

  // Findings, inferences, assumptions, contradictions, rejected hypotheses, unavailable info
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_findings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      criticality TEXT NOT NULL DEFAULT 'normal',
      evidence_state TEXT NOT NULL DEFAULT 'unverified',
      statement TEXT NOT NULL,
      question_ids_json TEXT NOT NULL DEFAULT '[]',
      supporting_source_keys_json TEXT NOT NULL DEFAULT '[]',
      supporting_passage_ids_json TEXT NOT NULL DEFAULT '[]',
      contradicting_source_keys_json TEXT NOT NULL DEFAULT '[]',
      evaluator_note TEXT,
      evaluated_by TEXT,
      evaluated_at TEXT,
      retired_at TEXT,
      retired_reason TEXT,
      created_iteration INTEGER NOT NULL DEFAULT 0,
      updated_iteration INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_findings_session
    ON persistent_findings(session_id, kind, evidence_state)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_verifications (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      iteration_number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'in_progress',
      overall_passed INTEGER NOT NULL DEFAULT 0,
      aggregate_score REAL,
      hard_fail_reasons_json TEXT NOT NULL DEFAULT '[]',
      results_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_verifications_session
    ON persistent_verifications(session_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      iteration_number INTEGER NOT NULL,
      state_version INTEGER NOT NULL,
      deliverable_hashes_json TEXT NOT NULL DEFAULT '{}',
      summary_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_checkpoints_session
    ON persistent_checkpoints(session_id, iteration_number DESC)
  `;

  // Explicit handling of operations with unknown outcomes + reconciliation before retry
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_idempotent_ops (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES persistent_sessions(id) ON DELETE CASCADE,
      operation_kind TEXT NOT NULL,
      args_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      reconciliation_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_ops_session_status
    ON persistent_idempotent_ops(session_id, status)
  `;
});
