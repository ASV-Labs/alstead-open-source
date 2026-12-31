import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("070-072 migrations", (it) => {
  it.effect("runs 070, 071, and 072 sequentially after 069 and creates all tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 69 });

      const executed = yield* runMigrations({ toMigrationInclusive: 72 });
      assert.deepStrictEqual(executed, [
        [70, "MemoryHubAndConsent"],
        [71, "BenchmarkHistoryAndSwarms"],
        [72, "AppStudioAndCompare"],
      ]);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'memory_items',
            'memory_connected_folders',
            'memory_edit_proposals',
            'memory_consent_settings',
            'memory_consent_grants',
            'local_model_benchmark_runs',
            'saved_swarms',
            'swarm_runs',
            'saved_apps',
            'saved_app_versions',
            'compare_sessions'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        [
          "compare_sessions",
          "local_model_benchmark_runs",
          "memory_connected_folders",
          "memory_consent_grants",
          "memory_consent_settings",
          "memory_edit_proposals",
          "memory_items",
          "saved_app_versions",
          "saved_apps",
          "saved_swarms",
          "swarm_runs",
        ],
      );

      const consentSettings = yield* sql<{ readonly policy: string }>`
        SELECT policy FROM memory_consent_settings WHERE id = 1
      `;
      assert.deepStrictEqual(consentSettings, [{ policy: "ask_always" }]);
    }),
  );
});
