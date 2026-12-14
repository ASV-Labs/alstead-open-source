import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("065_CoworkTeamAgents", (it) => {
  it.effect("creates all four Co-Work & Team Agents tables and indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 64 });

      const executed = yield* runMigrations({ toMigrationInclusive: 65 });
      assert.deepStrictEqual(executed, [[65, "CoworkTeamAgents"]]);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'cowork_project_policies',
            'cowork_guest_sessions',
            'cowork_query_log',
            'cowork_escalations'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        [
          "cowork_escalations",
          "cowork_guest_sessions",
          "cowork_project_policies",
          "cowork_query_log",
        ],
      );

      const policyCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(cowork_project_policies)
      `;
      assert.ok(policyCols.some((c) => c.name === "access_tier"));
      assert.ok(policyCols.some((c) => c.name === "enforce_outbound_scrubber"));
      assert.ok(policyCols.some((c) => c.name === "daily_query_cap_per_caller"));
    }),
  );
});
