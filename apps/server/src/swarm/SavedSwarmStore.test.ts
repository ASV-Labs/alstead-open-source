import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, type SwarmAgentSlot } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SavedSwarmStore from "./SavedSwarmStore.ts";

const testLayer = SavedSwarmStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeCrypto.layer),
);

function makeSlots(count: number): SwarmAgentSlot[] {
  return Array.from({ length: count }, (_, idx) => ({
    slotId: `slot-${idx + 1}`,
    roleName: `Agent ${idx + 1}`,
    instructions: `Instructions for agent ${idx + 1}`,
    environmentId: EnvironmentId.make("local"),
    instanceId: ProviderInstanceId.make(idx % 2 === 0 ? "claudeAgent" : "ollama"),
    model: idx % 2 === 0 ? "claude-sonnet-4-6" : "qwen3-coder:30b",
  }));
}

it.layer(testLayer)("SavedSwarmStore", (it) => {
  it.effect("seeds all 4 built-in presets and prevents mutating or deleting them", () =>
    Effect.gen(function* () {
      const store = yield* SavedSwarmStore.SavedSwarmStore;
      const presets = yield* store.listSaved();

      const names = presets.filter((p) => p.builtin).map((p) => p.name);
      assert.deepStrictEqual(names, [
        "Review my code",
        "Weigh a stack idea",
        "Help me decide",
        "Research brief",
      ]);

      const overwriteAttempt = yield* store
        .savePreset({
          id: "builtin-review-my-code",
          name: "Hacked",
          description: "Attempted overwrite",
          pattern: "review",
          contextPolicy: "isolated",
          agents: makeSlots(2),
        })
        .pipe(Effect.flip);
      assert.equal(overwriteAttempt.code, "builtin_immutable");

      const deleteAttempt = yield* store
        .deletePreset({ id: "builtin-help-me-decide" })
        .pipe(Effect.flip);
      assert.equal(deleteAttempt.code, "builtin_immutable");
    }),
  );

  it.effect("supports custom swarm preset CRUD and pattern count validation", () =>
    Effect.gen(function* () {
      const store = yield* SavedSwarmStore.SavedSwarmStore;

      const tooManyReview = yield* store
        .savePreset({
          name: "Oversized review",
          description: "6 agents in review",
          pattern: "review",
          contextPolicy: "isolated",
          agents: makeSlots(6),
        })
        .pipe(Effect.flip);
      assert.equal(tooManyReview.code, "invalid_agent_count");

      const created = yield* store.savePreset({
        name: "My Custom Team",
        description: "Local + frontier pair",
        pattern: "compare",
        contextPolicy: "tools_research",
        agents: makeSlots(6),
      });
      assert.equal(created.builtin, false);
      assert.equal(created.agents.length, 6);

      const updated = yield* store.savePreset({
        id: created.id,
        name: "My Updated Team",
        description: "Updated description",
        pattern: "review",
        contextPolicy: "isolated",
        agents: makeSlots(3),
      });
      assert.equal(updated.id, created.id);
      assert.equal(updated.name, "My Updated Team");
      assert.equal(updated.agents.length, 3);

      const loaded = yield* store.getPreset(created.id);
      assert.equal(loaded?.name, "My Updated Team");

      const deleted = yield* store.deletePreset({ id: created.id });
      assert.deepStrictEqual(deleted, { id: created.id, deleted: true });

      const missingDelete = yield* store.deletePreset({ id: created.id });
      assert.deepStrictEqual(missingDelete, { id: created.id, deleted: false });
    }),
  );

  it.effect("persists and updates swarm_runs", () =>
    Effect.gen(function* () {
      const store = yield* SavedSwarmStore.SavedSwarmStore;
      const slots = makeSlots(2);
      yield* store.saveRun({
        agents: slots,
        run: {
          runId: "run-1",
          prompt: "Compare caching strategies",
          pattern: "review",
          contextPolicy: "isolated",
          status: "running",
          startedAt: "2026-12-30T10:00:00.000Z" as never,
          completedAt: null,
          agentOutputs: slots.map((slot) => ({
            slotId: slot.slotId,
            roleName: slot.roleName,
            environmentId: slot.environmentId,
            model: slot.model,
            status: "queued",
            draftText: "",
          })),
          synthesizedAnswer: null,
          unresolvedDisagreements: [],
        },
      });

      yield* store.updateRun({
        runId: "run-1",
        prompt: "Compare caching strategies",
        pattern: "review",
        contextPolicy: "isolated",
        status: "completed",
        startedAt: "2026-12-30T10:00:00.000Z" as never,
        completedAt: "2026-12-30T10:01:00.000Z" as never,
        agentOutputs: slots.map((slot) => ({
          slotId: slot.slotId,
          roleName: slot.roleName,
          environmentId: slot.environmentId,
          model: slot.model,
          status: "completed",
          draftText: `Draft from ${slot.roleName}`,
          latencyMs: 420,
        })),
        synthesizedAnswer: "Use write-through caching with TTL.",
        unresolvedDisagreements: ["In-memory vs Redis for single-node"],
      });

      const fetched = yield* store.getRun("run-1");
      assert.equal(fetched?.status, "completed");
      assert.equal(fetched?.synthesizedAnswer, "Use write-through caching with TTL.");
      assert.deepStrictEqual(fetched?.unresolvedDisagreements, [
        "In-memory vs Redis for single-node",
      ]);

      const runs = yield* store.listRuns();
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.runId, "run-1");
    }),
  );
});
