import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE cowork_guest_sessions
    ADD COLUMN bound_principal_id TEXT
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cowork_guest_sessions_principal
    ON cowork_guest_sessions(bound_principal_id, project_cwd)
  `;
});
