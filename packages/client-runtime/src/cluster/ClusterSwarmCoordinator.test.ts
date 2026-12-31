import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadLaunchInput,
  type SwarmAgentSlot,
  type SwarmRunRecord,
} from "@alstead/contracts";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection } from "../state/orchestrationV2TestFixtures.ts";
import * as ClusterSwarmCoordinator from "./ClusterSwarmCoordinator.ts";

const layerTestCrypto = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => new Uint8Array(size),
    digest: (_algorithm, data) => Effect.succeed(data),
  }),
);

const envPrimary = EnvironmentId.make("mac-primary");
const envWorkerA = EnvironmentId.make("linux-gpu-1");
const envWorkerB = EnvironmentId.make("mac-studio-2");

function makeSlot(slotId: string, roleName: string, environmentId: EnvironmentId): SwarmAgentSlot {
  return {
    slotId,
    roleName,
    instructions: `Analyze as ${roleName}`,
    environmentId,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
  };
}

it.effect("dispatches single-environment swarm directly via singleNodeDispatcher", () =>
  Effect.gen(function* () {
    const dispatchedTo = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
    const layer = ClusterSwarmCoordinator.layerWithOptions({
      singleNodeDispatcher: (envId, input) =>
        Ref.update(dispatchedTo, (all) => [...all, envId]).pipe(
          Effect.as({
            runId: "single-run-1",
            prompt: input.prompt,
            pattern: input.pattern,
            contextPolicy: input.contextPolicy,
            status: "completed",
            startedAt: "2026-12-30T10:00:00.000Z",
            completedAt: "2026-12-30T10:00:01.000Z",
            agentOutputs: [],
            synthesizedAnswer: "Single node answer",
            unresolvedDisagreements: [],
          }),
        ),
    }).pipe(Layer.provideMerge(layerTestCrypto));

    yield* Effect.gen(function* () {
      const coordinator = yield* ClusterSwarmCoordinator.ClusterSwarmCoordinator;
      const result = yield* coordinator.run({
        prompt: "Review single env",
        pattern: "review",
        contextPolicy: "isolated",
        primaryEnvironmentId: envPrimary,
        agents: [makeSlot("s1", "A", envWorkerA), makeSlot("s2", "B", envWorkerA)],
      });

      assert.equal(result.runId, "single-run-1");
      assert.deepStrictEqual(yield* Ref.get(dispatchedTo), [envWorkerA]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "runs different EnvironmentIds concurrently, serializes same EnvironmentId, and synthesizes on primaryEnvironmentId",
  () =>
    Effect.gen(function* () {
      const activeByEnv = yield* Ref.make<ReadonlyMap<EnvironmentId, number>>(new Map());
      const maxByEnv = yield* Ref.make<ReadonlyMap<EnvironmentId, number>>(new Map());
      const totalActive = yield* Ref.make(0);
      const maxTotalActive = yield* Ref.make(0);
      const synthEnv = yield* Ref.make<EnvironmentId | null>(null);
      const progressStatuses: string[] = [];

      const layer = ClusterSwarmCoordinator.layerWithOptions({
        slotExecutor: (req) =>
          Effect.gen(function* () {
            if (req.phase === "synthesize") {
              yield* Ref.set(synthEnv, req.slot.environmentId);
              return { text: "Primary node synthesis", latencyMs: 30 };
            }
            const curEnv = yield* Ref.modify(activeByEnv, (m) => {
              const next = (m.get(req.slot.environmentId) ?? 0) + 1;
              return [next, new Map(m).set(req.slot.environmentId, next)] as const;
            });
            yield* Ref.update(maxByEnv, (m) =>
              new Map(m).set(
                req.slot.environmentId,
                Math.max(m.get(req.slot.environmentId) ?? 0, curEnv),
              ),
            );
            const tot = yield* Ref.updateAndGet(totalActive, (n) => n + 1);
            yield* Ref.update(maxTotalActive, (m) => Math.max(m, tot));

            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            yield* Ref.update(totalActive, (n) => Math.max(0, n - 1));
            yield* Ref.update(activeByEnv, (m) =>
              new Map(m).set(
                req.slot.environmentId,
                Math.max(0, (m.get(req.slot.environmentId) ?? 1) - 1),
              ),
            );

            if (req.phase === "review") {
              return {
                text: "Cross-review notes\nDISAGREEMENT: Node placement tradeoff",
                latencyMs: 25,
              };
            }
            return { text: `Draft from ${req.slot.roleName}`, latencyMs: 40 };
          }),
      }).pipe(Layer.provideMerge(layerTestCrypto));

      yield* Effect.gen(function* () {
        const coordinator = yield* ClusterSwarmCoordinator.ClusterSwarmCoordinator;
        // 2 slots on WorkerA, 2 slots on WorkerB -> should run up to 2 concurrently (1 per env)
        // Synthesis MUST run on envPrimary!
        const result = yield* coordinator.run({
          prompt: "Design multi-node caching",
          pattern: "review",
          contextPolicy: "isolated",
          primaryEnvironmentId: envPrimary,
          agents: [
            makeSlot("a1", "WorkerA-1", envWorkerA),
            makeSlot("a2", "WorkerA-2", envWorkerA),
            makeSlot("b1", "WorkerB-1", envWorkerB),
            makeSlot("b2", "WorkerB-2", envWorkerB),
          ],
          onProgress: (rec) => {
            progressStatuses.push(rec.status);
          },
        });

        assert.equal(result.status, "completed", JSON.stringify(result.agentOutputs));
        assert.equal(result.synthesizedAnswer, "Primary node synthesis");
        assert.deepStrictEqual(result.unresolvedDisagreements, ["Node placement tradeoff"]);
        assert.equal(yield* Ref.get(synthEnv), envPrimary);

        const maxPerEnv = yield* Ref.get(maxByEnv);
        assert.equal(maxPerEnv.get(envWorkerA), 1);
        assert.equal(maxPerEnv.get(envWorkerB), 1);
        assert.equal(yield* Ref.get(maxTotalActive), 2);

        assert.include(progressStatuses, "running");
        assert.include(progressStatuses, "reviewing");
        assert.include(progressStatuses, "synthesizing");
        assert.include(progressStatuses, "completed");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("cancels an active multi-environment cluster swarm run", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    let observedRunId = "";

    const layer = ClusterSwarmCoordinator.layerWithOptions({
      slotExecutor: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(gate)),
          Effect.as({ text: "Never" }),
        ),
    }).pipe(Layer.provideMerge(layerTestCrypto));

    yield* Effect.gen(function* () {
      const coordinator = yield* ClusterSwarmCoordinator.ClusterSwarmCoordinator;
      const runFiber = yield* coordinator
        .run({
          prompt: "Slow multi-node compare",
          pattern: "compare",
          contextPolicy: "isolated",
          primaryEnvironmentId: envPrimary,
          agents: [makeSlot("a1", "A1", envWorkerA), makeSlot("b1", "B1", envWorkerB)],
          onProgress: (rec: SwarmRunRecord) => {
            observedRunId = rec.runId;
          },
        })
        .pipe(Effect.forkChild);

      yield* Deferred.await(started);
      const cancelled = yield* coordinator.cancel(observedRunId);
      assert.equal(cancelled?.status, "cancelled");

      const joined = yield* Fiber.await(runFiber);
      assert.equal(joined._tag, "Success");
      if (joined._tag === "Success") {
        assert.equal(joined.value.status, "cancelled");
      }
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "polls single-node swarm.getRun until terminal when singleNodeDispatcher returns running immediately",
  () =>
    Effect.gen(function* () {
      const pollCount = yield* Ref.make(0);
      const progressStatuses: string[] = [];

      const layer = ClusterSwarmCoordinator.layerWithOptions({
        singleNodePollIntervalMs: 0,
        singleNodeDispatcher: (_envId, input) =>
          Effect.succeed({
            runId: "single-async-1",
            prompt: input.prompt,
            pattern: input.pattern,
            contextPolicy: input.contextPolicy,
            status: "running",
            startedAt: "2026-12-30T10:00:00.000Z",
            completedAt: null,
            agentOutputs: [],
            synthesizedAnswer: null,
            unresolvedDisagreements: [],
          }),
        singleNodePoller: (_envId, runId) =>
          Ref.updateAndGet(pollCount, (n) => n + 1).pipe(
            Effect.map((count): SwarmRunRecord => ({
              runId,
              prompt: "Async single node",
              pattern: "review",
              contextPolicy: "isolated",
              status: count === 1 ? "reviewing" : "completed",
              startedAt: "2026-12-30T10:00:00.000Z",
              completedAt: count >= 2 ? "2026-12-30T10:00:02.000Z" : null,
              agentOutputs: [],
              synthesizedAnswer: count >= 2 ? "Final async answer" : null,
              unresolvedDisagreements: [],
            })),
          ),
      }).pipe(Layer.provideMerge(layerTestCrypto));

      yield* Effect.gen(function* () {
        const coordinator = yield* ClusterSwarmCoordinator.ClusterSwarmCoordinator;
        const result = yield* coordinator.run({
          prompt: "Async single node",
          pattern: "review",
          contextPolicy: "isolated",
          primaryEnvironmentId: envPrimary,
          agents: [makeSlot("s1", "A", envWorkerA), makeSlot("s2", "B", envWorkerA)],
          onProgress: (rec) => {
            progressStatuses.push(rec.status);
          },
        });

        assert.equal(result.runId, "single-async-1");
        assert.equal(result.status, "completed", JSON.stringify(result.agentOutputs));
        assert.equal(result.synthesizedAnswer, "Final async answer");
        assert.deepStrictEqual(progressStatuses, ["running", "reviewing", "completed"]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "forwards approvedConsentId and includeMemoryIds into orchestration.launchThread for multi-env tools_research swarms",
  () =>
    Effect.gen(function* () {
      const capturedLaunches: Array<{
        readonly environmentId: EnvironmentId;
        readonly input: OrchestrationV2ThreadLaunchInput;
      }> = [];
      let threadSeq = 0;

      const makeRegistryForTest = () =>
        Effect.gen(function* () {
          const makeSupervisorForEnv = (envId: EnvironmentId) =>
            Effect.gen(function* () {
              const client = {
                [ORCHESTRATION_V2_WS_METHODS.launchThread]: (
                  launchInput: OrchestrationV2ThreadLaunchInput,
                ) =>
                  Effect.sync(() => {
                    capturedLaunches.push({ environmentId: envId, input: launchInput });
                    threadSeq += 1;
                    return {
                      threadId: ThreadId.make(`thread-${threadSeq}`),
                      projection: v2Projection,
                      resumed: false,
                    };
                  }),
                [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: ({
                  threadId,
                }: {
                  readonly threadId: ThreadId;
                }) =>
                  Effect.sync(() => ({
                    ...v2Projection,
                    runs: [
                      {
                        id: RunId.make(`run-${threadId}`),
                        threadId,
                        ordinal: 1,
                        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("claudeAgent"),
                          model: "claude-sonnet-4-6",
                        },
                        providerThreadId: null,
                        userMessageId: MessageId.make(`user-${threadId}`),
                        rootNodeId: null,
                        activeAttemptId: null,
                        status: "completed" as const,
                        requestedAt: v2Now,
                        startedAt: v2Now,
                        completedAt: v2Now,
                        checkpointId: null,
                        contextHandoffId: null,
                      },
                    ],
                    messages: [
                      {
                        id: MessageId.make(`msg-${threadId}`),
                        threadId,
                        runId: RunId.make(`run-${threadId}`),
                        nodeId: null,
                        role: "assistant" as const,
                        text: `Response on ${envId}`,
                        attachments: [],
                        streaming: false,
                        createdAt: v2Now,
                        updatedAt: v2Now,
                      },
                    ],
                  })),
                [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () =>
                  Effect.succeed({ sequence: 1 }),
              } as unknown as WsRpcProtocolClient;

              const session: RpcSession.RpcSession = {
                client,
                initialConfig: Effect.succeed({
                  environment: { capabilities: {} },
                } as never),
                subscribeServerConfig: () => Effect.die("unused") as never,
                ready: Effect.void,
                probe: Effect.void,
                closed: Effect.never,
              };

              return EnvironmentSupervisor.EnvironmentSupervisor.of({
                target: new PrimaryConnectionTarget({
                  environmentId: envId,
                  label: envId,
                  httpBaseUrl: "http://127.0.0.1:3773",
                  wsBaseUrl: "ws://127.0.0.1:3773",
                }),
                state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
                session: yield* SubscriptionRef.make(Option.some(session)),
                prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
                connect: Effect.void,
                disconnect: Effect.void,
                retryNow: Effect.void,
              });
            });

          const supA = yield* makeSupervisorForEnv(envWorkerA);
          const supB = yield* makeSupervisorForEnv(envWorkerB);
          const supMap = new Map<
            EnvironmentId,
            EnvironmentSupervisor.EnvironmentSupervisor["Service"]
          >([
            [envWorkerA, supA],
            [envWorkerB, supB],
          ]);

          return EnvironmentRegistry.EnvironmentRegistry.of({
            run: (envId, effect) =>
              effect.pipe(
                Effect.provideService(
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supMap.get(envId)!,
                ),
                Effect.provideService(RpcPermissionGuard, {
                  authorize: () => Effect.void,
                }),
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        });

      const registryLayer = Layer.effect(
        EnvironmentRegistry.EnvironmentRegistry,
        makeRegistryForTest(),
      );
      const layer = ClusterSwarmCoordinator.layer.pipe(
        Layer.provideMerge(registryLayer),
        Layer.provideMerge(layerTestCrypto),
      );

      yield* Effect.gen(function* () {
        const coordinator = yield* ClusterSwarmCoordinator.ClusterSwarmCoordinator;
        const result = yield* coordinator.run({
          prompt: "Research cluster deployment",
          pattern: "compare",
          contextPolicy: "tools_research",
          primaryEnvironmentId: envWorkerA,
          projectId: ProjectId.make("proj-1"),
          approvedConsentId: "cns_swarm_multi_1",
          includeMemoryIds: ["mem-1", "mem-2"],
          agents: [makeSlot("s1", "A", envWorkerA), makeSlot("s2", "B", envWorkerB)],
        });

        assert.equal(result.status, "completed", JSON.stringify(result.agentOutputs));
        assert.equal(capturedLaunches.length, 2);
        for (const launch of capturedLaunches) {
          assert.equal(launch.input.approvedConsentId, "cns_swarm_multi_1");
          assert.deepStrictEqual(launch.input.includeMemoryIds, ["mem-1", "mem-2"]);
        }

        capturedLaunches.length = 0;
        const isolatedResult = yield* coordinator.run({
          prompt: "Isolated compare",
          pattern: "compare",
          contextPolicy: "isolated",
          primaryEnvironmentId: envWorkerA,
          projectId: ProjectId.make("proj-1"),
          approvedConsentId: "cns_should_not_forward",
          includeMemoryIds: ["mem-1"],
          agents: [makeSlot("s1", "A", envWorkerA), makeSlot("s2", "B", envWorkerB)],
        });

        assert.equal(isolatedResult.status, "completed");
        assert.equal(capturedLaunches.length, 2);
        for (const launch of capturedLaunches) {
          assert.equal(launch.input.approvedConsentId, undefined);
          assert.deepStrictEqual(launch.input.includeMemoryIds, []);
        }
      }).pipe(Effect.provide(layer));
    }),
);
