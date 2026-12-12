import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("064_ScheduledTaskGateScript", (it) => {
  it.effect("adds a nullable gate_script column to scheduled_tasks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 63 });
      yield* runMigrations({ toMigrationInclusive: 64 });

      const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
        PRAGMA table_info(scheduled_tasks)
      `;
      const gateScript = columns.find((column) => column.name === "gate_script");

      assert.equal(gateScript?.name, "gate_script");
      assert.equal(gateScript?.notnull, 0);
    }),
  );
});
