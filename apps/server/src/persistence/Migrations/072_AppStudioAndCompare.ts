import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 072 — App Studio versioned saved apps (`saved_apps`, `saved_app_versions`)
 * and Inline Compare Models sessions (`compare_sessions`).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS saved_apps (
      app_id TEXT PRIMARY KEY,
      thread_id TEXT,
      title TEXT NOT NULL,
      current_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_saved_apps_thread
    ON saved_apps(thread_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS saved_app_versions (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL REFERENCES saved_apps(app_id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      verification_json TEXT,
      theme_overrides_json TEXT,
      change_summary TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(app_id, version)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_saved_app_versions_app
    ON saved_app_versions(app_id, version DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS compare_sessions (
      compare_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      targets_json TEXT NOT NULL DEFAULT '[]',
      rounds_json TEXT NOT NULL DEFAULT '[]',
      winner_target_key TEXT,
      collapsed_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_compare_sessions_project
    ON compare_sessions(project_id, updated_at DESC)
  `;
});
