import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as EditPreferenceLearner from "./EditPreferenceLearner.ts";
import * as MemoryHubStore from "./MemoryHubStore.ts";

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrationLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* SqlClient.SqlClient;
      yield* runMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  const storeLayer = MemoryHubStore.layer.pipe(Layer.provideMerge(migrationLayer));
  return EditPreferenceLearner.layer.pipe(Layer.provideMerge(storeLayer));
};

it.effect("creates opt-in proposal on style edit without silently mutating memory", () =>
  Effect.gen(function* () {
    const store = yield* MemoryHubStore.MemoryHubStore;
    const learner = yield* EditPreferenceLearner.EditPreferenceLearner;

    const result = yield* learner.recordEditSignal({
      originalText: "export interface UserProfile { name: string }",
      editedText: "export type UserProfile = { readonly name: string }",
      filePath: "src/types.ts",
    });
    assert.isNotNull(result.proposal);
    assert.strictEqual(result.proposal!.status, "pending");
    assert.strictEqual(result.proposal!.category, "preferences");

    // Memory store remains untouched until explicit acceptance
    assert.strictEqual((yield* store.listItems()).length, 0);

    // Duplicate edit signals do not spawn duplicate pending proposals
    const duplicate = yield* learner.recordEditSignal({
      originalText: "interface Config { a: string }",
      editedText: "type Config = { a: string }",
    });
    assert.isNull(duplicate.proposal);

    const accepted = yield* learner.resolveEditProposal({
      id: result.proposal!.id,
      decision: "accept",
    });
    assert.strictEqual(accepted.proposal.status, "accepted");
    assert.isDefined(accepted.createdMemoryItem);
    assert.strictEqual(accepted.createdMemoryItem!.sourceKind, "edit_learning");
    assert.strictEqual(accepted.createdMemoryItem!.approved, true);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("dismisses edit proposal without creating a memory item", () =>
  Effect.gen(function* () {
    const store = yield* MemoryHubStore.MemoryHubStore;
    const learner = yield* EditPreferenceLearner.EditPreferenceLearner;

    const result = yield* learner.recordEditSignal({
      originalText:
        "Here is a very long introductory paragraph explaining every single minor detail with lots of filler sentences and redundant transitions so that it easily exceeds the length threshold for testing.",
      editedText: "Summary: done.",
    });
    assert.isNotNull(result.proposal);

    const dismissed = yield* learner.resolveEditProposal({
      id: result.proposal!.id,
      decision: "dismiss",
    });
    assert.strictEqual(dismissed.proposal.status, "dismissed");
    assert.isUndefined(dismissed.createdMemoryItem);
    assert.strictEqual((yield* store.listItems()).length, 0);
  }).pipe(Effect.provide(makeTestLayer())),
);
