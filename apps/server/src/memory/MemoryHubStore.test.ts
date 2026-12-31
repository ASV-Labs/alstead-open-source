import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as MemoryHubStore from "./MemoryHubStore.ts";

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrationLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      yield* SqlClient.SqlClient;
      yield* runMigrations();
    }),
  ).pipe(Layer.provideMerge(sqliteLayer));
  return MemoryHubStore.layer.pipe(Layer.provideMerge(migrationLayer));
};

it.effect("persists memory items, filters by category/approved/search, and deletes cleanly", () =>
  Effect.gen(function* () {
    const store = yield* MemoryHubStore.MemoryHubStore;
    const item1 = yield* store.upsertItem({
      category: "identity",
      title: "Role",
      content: "Principal systems engineer building local-first AI tools.",
      sourceKind: "manual",
      approved: true,
    });
    const item2 = yield* store.upsertItem({
      category: "preferences",
      title: "Testing style",
      content: "Always prefer Effect vitest suites with in-memory SQLite.",
      sourceKind: "chatgpt_import",
      approved: false,
    });

    const all = yield* store.listItems();
    assert.strictEqual(all.length, 2);

    const approvedOnly = yield* store.listItems({ approvedOnly: true });
    assert.deepStrictEqual(
      approvedOnly.map((i) => i.id),
      [item1.id],
    );

    const searched = yield* store.listItems({ search: "sqlite" });
    assert.deepStrictEqual(
      searched.map((i) => i.id),
      [item2.id],
    );

    const updated = yield* store.upsertItem({
      id: item2.id,
      category: "preferences",
      title: "Testing style",
      content: "Prefer Effect vitest suites with in-memory SQLite and strict assertions.",
      sourceKind: "chatgpt_import",
      approved: true,
    });
    assert.strictEqual(updated.approved, true);
    assert.strictEqual(updated.createdAt, item2.createdAt);

    assert.isTrue(yield* store.deleteItem(item1.id));
    assert.isFalse(yield* store.deleteItem(item1.id));
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "persists connected folders, edit proposals, consent settings, and single-use grants",
  () =>
    Effect.gen(function* () {
      const store = yield* MemoryHubStore.MemoryHubStore;
      const folder = yield* store.upsertFolder({
        path: "/Users/demo/notes",
        label: "Personal Notes",
        includeGlobs: ["*.md"],
        lastIndexedAt: "2026-12-30T00:00:00.000Z",
        fileCount: 12,
      });
      assert.strictEqual(folder.fileCount, 12);
      assert.deepStrictEqual(folder.includeGlobs, ["*.md"]);
      assert.isTrue(yield* store.removeFolder(folder.id));

      const proposal = yield* store.insertEditProposal({
        category: "preferences",
        title: "Concise replies",
        content: "Prefer short, direct bullet points without filler.",
        evidenceSummary: "Edited 2 responses to remove preamble.",
      });
      assert.strictEqual(proposal.status, "pending");
      const resolved = yield* store.resolveEditProposal({ id: proposal.id, status: "accepted" });
      assert.strictEqual(resolved?.status, "accepted");

      const initialConsent = yield* store.getConsentSettings();
      assert.strictEqual(initialConsent.policy, "ask_always");
      const updatedConsent = yield* store.setConsentSettings({
        policy: "allow_trusted_search",
        trustedProviders: ["Anthropic", "Anthropic", "OpenAI"],
      });
      assert.strictEqual(updatedConsent.policy, "allow_trusted_search");
      assert.deepStrictEqual(updatedConsent.trustedProviders, ["Anthropic", "OpenAI"]);

      yield* store.upsertConsentGrant({
        consentId: "grant-1",
        destination: "cloud_provider",
        providerLabel: "Anthropic",
        memoryIds: ["m1", "m2"],
        approved: true,
        singleUse: true,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      assert.isTrue(yield* store.consumeConsentGrant("grant-1"));
      assert.isFalse(yield* store.consumeConsentGrant("grant-1"));
    }).pipe(Effect.provide(makeTestLayer())),
);
