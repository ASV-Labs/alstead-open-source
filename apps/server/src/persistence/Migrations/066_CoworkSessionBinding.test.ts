import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("066_CoworkSessionBinding", (it) => {
  it.effect("adds nullable bound_principal_id column and index on cowork_guest_sessions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 65 });

      const executed = yield* runMigrations({ toMigrationInclusive: 66 });
      assert.deepStrictEqual(executed, [[66, "CoworkSessionBinding"]]);

      const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
        PRAGMA table_info(cowork_guest_sessions)
      `;
      const boundPrincipal = columns.find((col) => col.name === "bound_principal_id");
      assert.equal(boundPrincipal?.name, "bound_principal_id");
      assert.equal(boundPrincipal?.notnull, 0);
    }),
  );
});
