import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Migration 069 — Persistent Mode Phase 1B Context Telemetry, Hardware Telemetry, and
 * Separated Verification Dimensions.
 *
 * Adds:
 * - `context_telemetry_json` & `hardware_telemetry_json` on `persistent_iterations`
 * - `dimensions_json` on `persistent_verifications`
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN context_telemetry_json TEXT`;
  yield* sql`ALTER TABLE persistent_iterations ADD COLUMN hardware_telemetry_json TEXT`;
  yield* sql`ALTER TABLE persistent_verifications ADD COLUMN dimensions_json TEXT`;
});
