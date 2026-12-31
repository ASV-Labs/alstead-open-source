import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 070 — Workshop-native Personal Intelligence / Memory Hub and
 * Server-Side Outbound Consent Gate tables.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT,
      approved INTEGER NOT NULL DEFAULT 1,
      confidence REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_memory_items_category_approved
    ON memory_items(category, approved, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_connected_folders (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      include_globs_json TEXT NOT NULL DEFAULT '[]',
      last_indexed_at TEXT,
      file_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_edit_proposals (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      evidence_summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_memory_edit_proposals_status
    ON memory_edit_proposals(status, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_consent_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      policy TEXT NOT NULL DEFAULT 'ask_always',
      trusted_providers_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    INSERT OR IGNORE INTO memory_consent_settings (id, policy, trusted_providers_json, updated_at)
    VALUES (1, 'ask_always', '[]', datetime('now'))
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_consent_grants (
      consent_id TEXT PRIMARY KEY,
      destination TEXT NOT NULL,
      provider_label TEXT NOT NULL,
      memory_ids_json TEXT NOT NULL DEFAULT '[]',
      approved INTEGER NOT NULL DEFAULT 0,
      single_use INTEGER NOT NULL DEFAULT 1,
      consumed_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
});
