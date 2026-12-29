import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 068 — Persistent Mode Finding Lifecycle, Verdict Cache, and Execution Telemetry.
 *
 * Adds:
 * 1. Stable finding canonical identities, immutable revision numbering, explicit lifecycle
 *    states (active | superseded | retracted | disputed | resolved), parent/superseded links,
 *    and active-revision indexing on `persistent_findings`.
 * 2. Content-addressed verdict caching (`persistent_verdict_cache`) keyed on normalized statement,
 *    supporting passage hashes, contradictory evidence hashes, evaluator model & version,
 *    evaluation prompt version, and verification policy version.
 * 3. Per-iteration & per-verification execution telemetry (inference/tool/retrieval/verification
 *    durations, peak RSS bytes, cache hits/misses).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Finding lifecycle & immutable revision columns
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN canonical_id TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN revision_number INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN is_current INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN lifecycle_status TEXT NOT NULL DEFAULT 'active'`;
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN parent_revision_id TEXT`;
  yield* sql`ALTER TABLE persistent_findings ADD COLUMN superseded_by_id TEXT`;

  // Backfill existing rows cleanly
  yield* sql`
    UPDATE persistent_findings
    SET canonical_id = id,
        revision_number = 1,
        is_current = CASE WHEN retired_at IS NOT NULL THEN 0 ELSE 1 END,
        lifecycle_status = CASE
          WHEN retired_at IS NOT NULL THEN 'retracted'
          WHEN evidence_state = 'disputed' THEN 'disputed'
          ELSE 'active'
        END
    WHERE canonical_id = ''
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_findings_canonical
    ON persistent_findings (session_id, canonical_id, revision_number)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_findings_current
    ON persistent_findings (session_id, is_current, lifecycle_status)
  `;

  // 2. Deterministic verdict cache (invalidates automatically when any fingerprint component changes)
  yield* sql`
    CREATE TABLE IF NOT EXISTS persistent_verdict_cache (
      cache_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      finding_canonical_id TEXT NOT NULL,
      evaluator_model TEXT NOT NULL,
      evaluator_model_version TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      verdict TEXT NOT NULL,
      rationale TEXT NOT NULL,
      independence TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_hit_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES persistent_sessions(id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_persistent_verdict_cache_session
    ON persistent_verdict_cache (session_id, finding_canonical_id)
  `;

  // 3. Per-iteration & per-verification execution telemetry
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN inference_duration_ms INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN tool_duration_ms INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN retrieval_duration_ms INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN verification_duration_ms INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN peak_rss_bytes INTEGER NOT NULL DEFAULT 0`;

  yield* sql`ALTER TABLE persistent_verifications ADD COLUMN cache_hits INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_verifications ADD COLUMN cache_misses INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE persistent_verifications ADD COLUMN evaluation_duration_ms INTEGER NOT NULL DEFAULT 0`;
});
