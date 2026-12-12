import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("063_InferenceRequests", (it) => {
  it.effect("creates the request log with a nullable stop reason", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 62 });
      yield* runMigrations({ toMigrationInclusive: 63 });

      const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
        PRAGMA table_info(inference_requests)
      `;
      const stopReason = columns.find((column) => column.name === "stop_reason");

      assert.equal(stopReason?.name, "stop_reason");
      assert.equal(stopReason?.notnull, 0);
    }),
  );
});
