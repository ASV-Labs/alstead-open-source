import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 073 — Persisted opt-in/off switch for Memory Hub Edit-Preference Learning (`MEM-07`).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(memory_consent_settings)
  `;
  if (!cols.some((col) => col.name === "edit_learning_enabled")) {
    yield* sql`
      ALTER TABLE memory_consent_settings
      ADD COLUMN edit_learning_enabled INTEGER NOT NULL DEFAULT 1
    `;
  }
});
