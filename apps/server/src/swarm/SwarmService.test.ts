import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type SwarmAgentSlot,
  type SwarmError,
  type SwarmRunRecord,
} from "@alstead/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SavedSwarmStore from "./SavedSwarmStore.ts";
import * as SwarmService from "./SwarmService.ts";

const envLocal = EnvironmentId.make("local");
const envRemote = EnvironmentId.make("remote-studio");

function makeSlot(
  slotId: string,
  roleName: string,
  environmentId: EnvironmentId = envLocal,
  model = "claude-sonnet-4-6",
): SwarmAgentSlot {
  return {
    slotId,
    roleName,
    instructions: `Focus on ${roleName}`,
    environmentId,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model,
  };
}

function makeLayer(options: SwarmService.SwarmServiceOptions) {
  return SwarmService.layerWithOptions(options).pipe(
    Layer.provideMerge(SavedSwarmStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
  );
}

const isTerminalStatus = (status: SwarmRunRecord["status"]) =>
  status === "completed" || status === "failed" || status === "cancelled";

const waitForSwarmRun = (
  swarm: SwarmService.SwarmService["Service"],
  runId: string,
): Effect.Effect<SwarmRunRecord, SwarmError> =>
  Effect.gen(function* () {
    for (let i = 0; i < 500; i += 1) {
      const current = yield* swarm.getRun({ runId });
      if (isTerminalStatus(current.status)) {
        return current;
      }
      yield* Effect.yieldNow;
    }
    return yield* Effect.die(new Error(`Timed out waiting for swarm run ${runId} to settle`));
  });

it.effect("runs Review swarm (draft -> cross-review -> synthesis) and flags disagreements", () =>
  Effect.gen(function* () {
    const requests = yield* Ref.make<ReadonlyArray<SwarmService.SwarmExecutionRequest>>([]);
    const layer = makeLayer({
      executor: (req) =>
        Ref.update(requests, (all) => [...all, req]).pipe(
          Effect.as(
            req.phase === "draft"
              ? { text: `Draft by ${req.slot.roleName}`, latencyMs: 120 }
              : req.phase === "review"
                ? {
                    text: `Review by ${req.slot.roleName}\nDISAGREEMENT: SQLite vs Postgres for multi-node`,
                    latencyMs: 90,
                  }
                : {
                    text: "Final synthesized recommendation: use SQLite for local-first.",
                    latencyMs: 80,
                  },
          ),
        ),
    });

    yield* Effect.gen(function* () {
      const swarm = yield* SwarmService.SwarmService;
      const agents = [
        makeSlot("s1", "Architect", envLocal),
        makeSlot("s2", "Skeptic", envRemote),
        makeSlot("s3", "Builder", envLocal),
      ];

      // Review rejects > 5 agents
      const tooMany = yield* swarm
        .run({
          prompt: "Test",
          pattern: "review",
          contextPolicy: "isolated",
          agents: Array.from({ length: 6 }, (_, i) => makeSlot(`a-${i}`, `Role ${i}`)),
        })
        .pipe(Effect.flip);
      assert.equal(tooMany.code, "invalid_agent_count");

      const launched = yield* swarm.run({
        prompt: "Should we store swarm runs in SQLite?",
        pattern: "review",
        contextPolicy: "isolated",
        agents,
        includeMemoryIds: ["mem-secret-1"],
      });
      assert.equal(launched.status, "running");

      const result = yield* waitForSwarmRun(swarm, launched.runId);
      assert.equal(result.status, "completed");
      assert.equal(result.agentOutputs.length, 3);
      assert.equal(
        result.synthesizedAnswer,
        "Final synthesized recommendation: use SQLite for local-first.",
      );
      assert.deepStrictEqual(result.unresolvedDisagreements, ["SQLite vs Postgres for multi-node"]);

      // Verify isolated contextPolicy stripped tools, history, files, and memory IDs
      const recorded = yield* Ref.get(requests);
      assert.equal(recorded.length, 3 + 3 + 1); // 3 drafts + 3 reviews + 1 synthesis
      for (const req of recorded) {
        assert.deepStrictEqual(req.allowedTools, []);
        assert.equal(req.includeHistory, false);
        assert.equal(req.includeWorkspaceFiles, false);
        assert.deepStrictEqual(req.includeMemoryIds, []);
        assert.equal(req.runtimeModeCeiling, "approval-required");
      }

      const persisted = yield* swarm.getRun({ runId: result.runId });
      assert.equal(persisted.runId, result.runId);
      assert.equal(persisted.status, "completed");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "runs Compare swarm (up to 10 agents) in parallel across environments and serializes same-environment slots",
  () =>
    Effect.gen(function* () {
      const activeByEnv = yield* Ref.make<ReadonlyMap<EnvironmentId, number>>(new Map());
      const maxByEnv = yield* Ref.make<ReadonlyMap<EnvironmentId, number>>(new Map());
      const totalConcurrent = yield* Ref.make(0);
      const maxTotalConcurrent = yield* Ref.make(0);

      const layer = makeLayer({
        executor: (req) =>
          Effect.gen(function* () {
            const envCount = yield* Ref.modify(activeByEnv, (m) => {
              const nextCount = (m.get(req.slot.environmentId) ?? 0) + 1;
              return [nextCount, new Map(m).set(req.slot.environmentId, nextCount)] as const;
            });
            yield* Ref.update(maxByEnv, (m) =>
              new Map(m).set(
                req.slot.environmentId,
                Math.max(m.get(req.slot.environmentId) ?? 0, envCount),
              ),
            );
            const tot = yield* Ref.updateAndGet(totalConcurrent, (n) => n + 1);
            yield* Ref.update(maxTotalConcurrent, (m) => Math.max(m, tot));

            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            yield* Ref.update(totalConcurrent, (n) => Math.max(0, n - 1));
            yield* Ref.update(activeByEnv, (m) =>
              new Map(m).set(
                req.slot.environmentId,
                Math.max(0, (m.get(req.slot.environmentId) ?? 1) - 1),
              ),
            );
            return { text: `Compare output from ${req.slot.roleName}`, latencyMs: 50 };
          }),
      });

      yield* Effect.gen(function* () {
        const swarm = yield* SwarmService.SwarmService;
        // 4 slots on envLocal, 4 slots on envRemote = 8 total
        const agents = [
          ...Array.from({ length: 4 }, (_, i) => makeSlot(`l-${i}`, `Local ${i}`, envLocal)),
          ...Array.from({ length: 4 }, (_, i) => makeSlot(`r-${i}`, `Remote ${i}`, envRemote)),
        ];

        const launched = yield* swarm.run({
          prompt: "Compare caching tradeoffs",
          pattern: "compare",
          contextPolicy: "isolated",
          agents,
        });
        assert.equal(launched.status, "running");

        const result = yield* waitForSwarmRun(swarm, launched.runId);
        assert.equal(result.status, "completed");
        assert.equal(result.agentOutputs.length, 8);
        assert.equal(result.synthesizedAnswer, null);
        assert.deepStrictEqual(result.unresolvedDisagreements, []);
        for (const output of result.agentOutputs) {
          assert.equal(output.reviewNotes, undefined);
        }

        const maxPerEnv = yield* Ref.get(maxByEnv);
        assert.equal(maxPerEnv.get(envLocal), 1);
        assert.equal(maxPerEnv.get(envRemote), 1);
        assert.equal(yield* Ref.get(maxTotalConcurrent), 2);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("enforces tools_research outbound consent evaluator and approval-required ceiling", () =>
  Effect.gen(function* () {
    const capturedRequests = yield* Ref.make<ReadonlyArray<SwarmService.SwarmExecutionRequest>>([]);
    const layer = makeLayer({
      outboundConsentEvaluator: (check) =>
        check.approvedConsentId === "consent-ok"
          ? Effect.succeed({
              status: "allowed",
              memoryContextBlock:
                "<personal_memory_context>Prefers Effect TS</personal_memory_context>",
            })
          : Effect.succeed({
              status: "needs_consent",
              request: {
                consentId: "consent-pending-1",
                destination: "cloud_provider",
                providerLabel: "Claude",
                queryPreview: check.prompt,
                memoryIds: ["mem-1"],
                memorySummaries: [
                  {
                    id: "mem-1",
                    category: "preferences",
                    title: "TS",
                    preview: "Prefers Effect TS",
                  },
                ],
              },
            }),
      executor: (req) =>
        Ref.update(capturedRequests, (all) => [...all, req]).pipe(
          Effect.as({ text: "Research result", latencyMs: 40 }),
        ),
    });

    yield* Effect.gen(function* () {
      const swarm = yield* SwarmService.SwarmService;
      const agents = [makeSlot("s1", "Investigator"), makeSlot("s2", "Checker")];

      const blocked = yield* swarm
        .run({
          prompt: "Audit our Effect architecture",
          pattern: "compare",
          contextPolicy: "tools_research",
          projectId: ProjectId.make("proj-1"),
          agents,
          includeMemoryIds: ["mem-1"],
        })
        .pipe(Effect.flip);
      assert.equal(blocked.code, "consent_required");
      assert.equal((yield* Ref.get(capturedRequests)).length, 0);

      const launchedAllowed = yield* swarm.run({
        prompt: "Audit our Effect architecture",
        pattern: "compare",
        contextPolicy: "tools_research",
        projectId: ProjectId.make("proj-1"),
        agents,
        includeMemoryIds: ["mem-1"],
        approvedConsentId: "consent-ok",
      });
      assert.equal(launchedAllowed.status, "running");
      const allowed = yield* waitForSwarmRun(swarm, launchedAllowed.runId);
      assert.equal(allowed.status, "completed");

      const reqs = yield* Ref.get(capturedRequests);
      assert.equal(reqs.length, 2);
      for (const req of reqs) {
        assert.include(req.allowedTools, "project_read_file");
        assert.include(req.prompt, "<personal_memory_context>");
        assert.equal(req.runtimeModeCeiling, "approval-required");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "returns running immediately, updates SQLite live across phases, and cancels in-flight runs cleanly",
  () =>
    Effect.gen(function* () {
      const draftGate = yield* Deferred.make<void>();
      const reviewGate = yield* Deferred.make<void>();
      const draftStarted = yield* Deferred.make<void>();
      const reviewStarted = yield* Deferred.make<void>();

      const layer = makeLayer({
        executor: (req) =>
          Effect.gen(function* () {
            if (req.phase === "draft") {
              yield* Deferred.succeed(draftStarted, undefined).pipe(Effect.ignore);
              yield* Deferred.await(draftGate);
              return { text: `Draft ${req.slot.roleName}`, latencyMs: 10 };
            }
            if (req.phase === "review") {
              yield* Deferred.succeed(reviewStarted, undefined).pipe(Effect.ignore);
              yield* Deferred.await(reviewGate);
              return { text: "Review ok", latencyMs: 10 };
            }
            return { text: "Synthesized", latencyMs: 10 };
          }),
      });

      yield* Effect.gen(function* () {
        const swarm = yield* SwarmService.SwarmService;
        const initial = yield* swarm.run({
          prompt: "Non-blocking live progress",
          pattern: "review",
          contextPolicy: "isolated",
          agents: [makeSlot("s1", "A1", envLocal), makeSlot("s2", "A2", envRemote)],
        });
        assert.equal(initial.status, "running");

        yield* Deferred.await(draftStarted);
        const midDraft = yield* swarm.getRun({ runId: initial.runId });
        assert.equal(midDraft.status, "running");

        yield* Deferred.succeed(draftGate, undefined);
        yield* Deferred.await(reviewStarted);
        const midReview = yield* swarm.getRun({ runId: initial.runId });
        assert.equal(midReview.status, "reviewing");

        yield* Deferred.succeed(reviewGate, undefined);
        const finished = yield* waitForSwarmRun(swarm, initial.runId);
        assert.equal(finished.status, "completed");
        assert.equal(finished.synthesizedAnswer, "Synthesized");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("cancels an in-flight swarm run cleanly", () =>
  Effect.gen(function* () {
    const slotStarted = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const layer = makeLayer({
      executor: () =>
        Deferred.succeed(slotStarted, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.as({ text: "Never reached" }),
        ),
    });

    yield* Effect.gen(function* () {
      const swarm = yield* SwarmService.SwarmService;
      const started = yield* swarm.run({
        prompt: "Long running task",
        pattern: "compare",
        contextPolicy: "isolated",
        agents: [makeSlot("s1", "A1", envLocal), makeSlot("s2", "A2", envRemote)],
      });
      assert.equal(started.status, "running");

      yield* Deferred.await(slotStarted);

      const cancelled = yield* swarm.cancel({ runId: started.runId });
      assert.equal(cancelled.status, "cancelled");
      assert.isTrue(cancelled.agentOutputs.every((o) => o.status === "cancelled"));

      const persisted = yield* swarm.getRun({ runId: started.runId });
      assert.equal(persisted.status, "cancelled");
      assert.isTrue(persisted.agentOutputs.every((o) => o.status === "cancelled"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("serializes slots across concurrent swarm.run calls sharing the same EnvironmentId", () =>
  Effect.gen(function* () {
    const activeLocal = yield* Ref.make(0);
    const maxLocal = yield* Ref.make(0);
    const layer = makeLayer({
      executor: (req) =>
        Effect.gen(function* () {
          const cur = yield* Ref.updateAndGet(activeLocal, (n) => n + 1);
          yield* Ref.update(maxLocal, (m) => Math.max(m, cur));
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Ref.update(activeLocal, (n) => Math.max(0, n - 1));
          return { text: `Done ${req.slot.slotId}`, latencyMs: 10 };
        }),
    });

    yield* Effect.gen(function* () {
      const swarm = yield* SwarmService.SwarmService;
      const [launchedA, launchedB] = yield* Effect.all(
        [
          swarm.run({
            prompt: "Run A",
            pattern: "compare",
            contextPolicy: "isolated",
            agents: [makeSlot("a1", "A1", envLocal), makeSlot("a2", "A2", envLocal)],
          }),
          swarm.run({
            prompt: "Run B",
            pattern: "compare",
            contextPolicy: "isolated",
            agents: [makeSlot("b1", "B1", envLocal), makeSlot("b2", "B2", envLocal)],
          }),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(launchedA.status, "running");
      assert.equal(launchedB.status, "running");

      const [runA, runB] = yield* Effect.all(
        [waitForSwarmRun(swarm, launchedA.runId), waitForSwarmRun(swarm, launchedB.runId)],
        { concurrency: "unbounded" },
      );

      assert.equal(runA.status, "completed");
      assert.equal(runB.status, "completed");
      assert.equal(yield* Ref.get(maxLocal), 1);
    }).pipe(Effect.provide(layer));
  }),
);
