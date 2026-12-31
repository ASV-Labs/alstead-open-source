import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 071 — Per-computer real-work local model benchmark history (stoppable/resumable)
 * and Saved Swarms + Swarm Execution runs.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS local_model_benchmark_runs (
      run_id TEXT PRIMARY KEY,
      computer_id TEXT NOT NULL,
      computer_label TEXT NOT NULL,
      status TEXT NOT NULL,
      categories_json TEXT NOT NULL DEFAULT '[]',
      total_models INTEGER NOT NULL DEFAULT 0,
      completed_models INTEGER NOT NULL DEFAULT 0,
      entries_json TEXT NOT NULL DEFAULT '[]',
      recommended_lane_models_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_benchmark_runs_computer
    ON local_model_benchmark_runs(computer_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS saved_swarms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      pattern TEXT NOT NULL,
      context_policy TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0,
      agents_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_runs (
      run_id TEXT PRIMARY KEY,
      prompt TEXT NOT NULL,
      pattern TEXT NOT NULL,
      context_policy TEXT NOT NULL,
      status TEXT NOT NULL,
      agents_json TEXT NOT NULL DEFAULT '[]',
      agent_outputs_json TEXT NOT NULL DEFAULT '[]',
      synthesized_answer TEXT,
      unresolved_disagreements_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_runs_started
    ON swarm_runs(started_at DESC)
  `;
});
