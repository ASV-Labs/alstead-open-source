import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS cowork_project_policies (
      project_cwd TEXT PRIMARY KEY,
      project_name TEXT NOT NULL,
      agent_handle TEXT NOT NULL,
      access_tier TEXT NOT NULL DEFAULT 'L0',
      published_summary TEXT NOT NULL DEFAULT '',
      allowed_handles_json TEXT NOT NULL DEFAULT '[]',
      prefer_local_model INTEGER NOT NULL DEFAULT 1,
      enforce_outbound_scrubber INTEGER NOT NULL DEFAULT 1,
      daily_query_cap_per_caller INTEGER NOT NULL DEFAULT 0,
      default_lease_hours INTEGER NOT NULL DEFAULT 24,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cowork_project_policies_tier
    ON cowork_project_policies(access_tier)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS cowork_guest_sessions (
      session_id TEXT PRIMARY KEY,
      project_cwd TEXT NOT NULL,
      project_name TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      owner_handle TEXT NOT NULL,
      delegated_by_handle TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_display_name TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      access_tier TEXT NOT NULL,
      worktree_rel_path TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      lease_expires_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cowork_guest_sessions_status
    ON cowork_guest_sessions(status, project_cwd)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS cowork_query_log (
      query_id TEXT PRIMARY KEY,
      project_cwd TEXT NOT NULL,
      agent_handle TEXT NOT NULL,
      caller_handle TEXT NOT NULL,
      caller_agent_id TEXT,
      access_tier TEXT NOT NULL,
      prompt_preview TEXT NOT NULL,
      confidence TEXT NOT NULL,
      needs_human_escalation INTEGER NOT NULL DEFAULT 0,
      escalation_id TEXT,
      redactions_applied INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cowork_query_log_caller_time
    ON cowork_query_log(project_cwd, caller_handle, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS cowork_escalations (
      escalation_id TEXT PRIMARY KEY,
      project_cwd TEXT NOT NULL,
      project_name TEXT NOT NULL,
      agent_handle TEXT NOT NULL,
      caller_handle TEXT NOT NULL,
      question TEXT NOT NULL,
      draft_answer TEXT,
      resolution_answer TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cowork_escalations_status
    ON cowork_escalations(status, created_at)
  `;
});
