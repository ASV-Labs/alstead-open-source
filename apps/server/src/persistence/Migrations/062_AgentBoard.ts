import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The local-models integration branch also claims 062; renumber whichever lands second.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_board_agents (
      agent_id TEXT PRIMARY KEY,
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_board_cards (
      card_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      agent_id TEXT,
      status TEXT NOT NULL,
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_agent_board_cards_status
    ON agent_board_cards(status, agent_id, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS agent_board_project_settings (
      project_id TEXT PRIMARY KEY,
      permission_mode TEXT
    )
  `;
});
