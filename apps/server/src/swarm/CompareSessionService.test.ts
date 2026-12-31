import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  InferenceServerId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type CompareTarget,
} from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as CompareSessionService from "./CompareSessionService.ts";

const projectId = ProjectId.make("proj-compare");
const projectRoot = "/tmp/compare-repo";

interface LaunchedCall {
  readonly model: string;
  readonly instanceId: string;
  readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
}

function makeTestHarness(options: {
  readonly isGitRepo: boolean;
  readonly dirtyWorktreePaths?: ReadonlySet<string>;
}) {
  return Effect.gen(function* () {
    const launches = yield* Ref.make<ReadonlyArray<LaunchedCall>>([]);
    const sends = yield* Ref.make<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly text: string }>
    >([]);
    const dispatchedTypes = yield* Ref.make<
      ReadonlyArray<{ readonly type: string; readonly threadId?: ThreadId }>
    >([]);
    const removedWorktrees = yield* Ref.make<ReadonlyArray<string>>([]);
    const activeTurnCount = yield* Ref.make(0);
    const maxConcurrentLocalTurns = yield* Ref.make(0);
    const threadWorktrees = yield* Ref.make<ReadonlyMap<ThreadId, string | null>>(new Map());
    const threadContents = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map());
    const turnGates = yield* Ref.make<ReadonlyMap<ThreadId, Deferred.Deferred<void>>>(new Map());

    const getOrCreateGate = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(turnGates)).get(threadId);
        if (existing !== undefined) return existing;
        const gate = yield* Deferred.make<void>();
        yield* Ref.update(turnGates, (m) => new Map(m).set(threadId, gate));
        return gate;
      });

    const layer = Layer.provideMerge(
      CompareSessionService.layer,
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        NodeCrypto.layer,
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id: projectId,
                    title: "Compare Repo",
                    workspaceRoot: projectRoot,
                    scripts: [],
                  } as never)
                : Option.none(),
            ),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          isRepository: () => Effect.succeed(options.isGitRepo),
          localStatus: ({ cwd }) =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: false,
              isDefaultRef: false,
              refName: "compare-branch",
              hasWorkingTreeChanges: options.dirtyWorktreePaths?.has(cwd) ?? false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          removeWorktree: ({ path }) =>
            Ref.update(removedWorktrees, (all) => [...all, path]).pipe(Effect.asVoid),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: (instanceId) => {
            if (instanceId === "ollama") {
              return Effect.succeed({
                instanceId,
                driverKind: ProviderDriverKind.make("opencode"),
                snapshot: {
                  getSnapshot: Effect.succeed({
                    inference: "local",
                    inferenceServerId: InferenceServerId.make("local-ollama"),
                  } as never),
                },
              } as never);
            }
            return Effect.succeed({
              instanceId,
              driverKind: ProviderDriverKind.make("claudeAgent"),
              snapshot: {
                getSnapshot: Effect.succeed({
                  inference: "cloud",
                } as never),
              },
            } as never);
          },
        }),
        Layer.mock(InferenceRequests.InferenceRequestLog)({
          latestForThread: () =>
            Effect.succeed({
              serverId: InferenceServerId.make("local-ollama"),
              model: "qwen3-coder:30b",
              completedAt: "2026-12-30T10:00:05.000Z",
              promptTokens: 100,
              cachedPromptTokens: 0,
              completionTokens: 200,
              queueWaitMs: 10,
              ttftMs: 120,
              decodeTokensPerSecond: 64.5,
            }),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              const all = yield* Ref.updateAndGet(launches, (prev) => [
                ...prev,
                {
                  model: input.modelSelection.model,
                  instanceId: input.modelSelection.instanceId,
                  workspaceStrategy: input.workspaceStrategy,
                },
              ]);
              const threadId = ThreadId.make(`compare-thread-${all.length}`);
              const wtPath =
                input.workspaceStrategy.type === "worktree"
                  ? `/tmp/worktrees/compare-${all.length}`
                  : null;
              yield* Ref.update(threadWorktrees, (m) => new Map(m).set(threadId, wtPath));
              yield* Ref.update(threadContents, (m) =>
                new Map(m).set(threadId, `Reply from ${input.modelSelection.model}`),
              );
              return { threadId } as never;
            }),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) =>
            Effect.gen(function* () {
              const active = yield* Ref.updateAndGet(activeTurnCount, (n) => n + 1);
              yield* Ref.update(maxConcurrentLocalTurns, (max) => Math.max(max, active));
              yield* Ref.update(sends, (all) => [
                ...all,
                { threadId: input.threadId, text: input.text },
              ]);
              return {
                run: { id: RunId.make(`run-${input.threadId}`) },
              } as never;
            }),
          waitForThread: (input) =>
            Effect.gen(function* () {
              const gate = yield* getOrCreateGate(input.threadId);
              yield* Deferred.await(gate);
              yield* Ref.update(activeTurnCount, (n) => Math.max(0, n - 1));
              return {
                threadId: input.threadId,
                run: {
                  id: RunId.make(`run-${input.threadId}`),
                  status: "completed",
                  startedAt: DateTime.makeUnsafe("2026-12-30T10:00:00.000Z"),
                  completedAt: DateTime.makeUnsafe("2026-12-30T10:00:01.250Z"),
                },
                timedOut: false,
              } as never;
            }),
          getProjectThreadRecords: (input) =>
            Effect.gen(function* () {
              const text = (yield* Ref.get(threadContents)).get(input.threadId) ?? "";
              return {
                thread: {
                  id: input.threadId,
                  worktreePath: (yield* Ref.get(threadWorktrees)).get(input.threadId) ?? null,
                },
                runs: [
                  {
                    id: RunId.make(`run-${input.threadId}`),
                    ordinal: 1,
                    userMessageId: MessageId.make("m1"),
                    status: "completed",
                    startedAt: DateTime.makeUnsafe("2026-12-30T10:00:00.000Z"),
                    completedAt: DateTime.makeUnsafe("2026-12-30T10:00:01.250Z"),
                  },
                ],
                messages: [
                  {
                    id: MessageId.make("a1"),
                    role: "assistant",
                    runId: RunId.make(`run-${input.threadId}`),
                    text,
                  },
                ],
              } as never;
            }),
          getThreadRecords: (threadId) =>
            Effect.gen(function* () {
              const worktreePath = (yield* Ref.get(threadWorktrees)).get(threadId) ?? null;
              return {
                thread: {
                  id: threadId,
                  worktreePath,
                },
              } as never;
            }),
          interruptThread: () => Effect.succeed({ type: "no_active_run" } as never),
          dispatch: (cmd) =>
            Ref.update(dispatchedTypes, (all) => [
              ...all,
              {
                type: cmd.type,
                ...("threadId" in cmd ? { threadId: cmd.threadId } : {}),
              },
            ]).pipe(Effect.as({ sequence: 1 } as never)),
        }),
      ),
    );

    const completeThread = (threadId: ThreadId) =>
      getOrCreateGate(threadId).pipe(Effect.flatMap((gate) => Deferred.succeed(gate, undefined)));

    return {
      layer,
      launches,
      sends,
      dispatchedTypes,
      removedWorktrees,
      maxConcurrentLocalTurns,
      completeThread,
    };
  });
}

const TARGET_CLAUDE: CompareTarget = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
  displayName: "Claude Sonnet 4.6",
};

const TARGET_OLLAMA: CompareTarget = {
  instanceId: ProviderInstanceId.make("ollama"),
  model: "qwen3-coder:30b",
  displayName: "Qwen3 Coder 30B",
};

const TARGET_CODEX: CompareTarget = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  displayName: "GPT-5.4",
};

it.effect(
  "provisions isolated worktrees per target, broadcasts follow-ups, and cleans only clean non-winner worktrees",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness({
        isGitRepo: true,
        // Target 3's worktree is dirty and MUST be preserved; Target 2's is clean and MUST be removed.
        dirtyWorktreePaths: new Set(["/tmp/worktrees/compare-3"]),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* CompareSessionService.CompareSessionService;

          // Rejects fewer than 2 targets
          const tooFew = yield* service
            .start({
              projectId,
              prompt: "Compare this",
              targets: [TARGET_CLAUDE],
            })
            .pipe(Effect.flip);
          assert.equal(tooFew.code, "invalid_target_count");

          const session = yield* service.start({
            projectId,
            prompt: "Design a rate limiter",
            targets: [TARGET_CLAUDE, TARGET_OLLAMA, TARGET_CODEX],
            envMode: "worktree",
          });

          assert.equal(session.rounds.length, 1);
          assert.equal(session.rounds[0]?.responses.length, 3);

          const launches = yield* Ref.get(harness.launches);
          assert.equal(launches.length, 3);
          for (const launch of launches) {
            assert.equal(launch.workspaceStrategy.type, "worktree");
          }

          // Resolve all 3 targets
          for (const resp of session.rounds[0]!.responses) {
            yield* harness.completeThread(resp.threadId);
          }

          const synced = yield* service.getSession({ compareId: session.compareId });
          const ollamaResp = synced.rounds[0]!.responses.find(
            (r) => r.target.instanceId === "ollama",
          );
          assert.equal(ollamaResp?.status, "completed");
          assert.equal(ollamaResp?.costUsd, 0);
          assert.equal(ollamaResp?.tokensPerSecond, 64.5);
          assert.equal(ollamaResp?.latencyMs, 1250);
          assert.equal(ollamaResp?.content, "Reply from qwen3-coder:30b");

          // Follow-up broadcasts to all 3 threads
          const afterFollowUp = yield* service.sendFollowUp({
            compareId: session.compareId,
            prompt: "Now add sliding window support",
          });
          assert.equal(afterFollowUp.rounds.length, 2);
          const sends = yield* Ref.get(harness.sends);
          assert.equal(sends.length, 3);

          // Select target 1 (Claude) as winner
          const winnerKey = session.rounds[0]!.responses[0]!.targetKey;
          const collapsed = yield* service.selectWinner({
            compareId: session.compareId,
            targetKey: winnerKey,
          });
          assert.equal(collapsed.winnerTargetKey, winnerKey);
          assert.equal(collapsed.collapsedThreadId, session.rounds[0]!.responses[0]!.threadId);

          // Non-winning threads (2 and 3) archived
          const dispatched = yield* Ref.get(harness.dispatchedTypes);
          const archivedIds = dispatched
            .filter((d) => d.type === "thread.archive")
            .map((d) => d.threadId);
          assert.deepStrictEqual(archivedIds.toSorted(), [
            ThreadId.make("compare-thread-2"),
            ThreadId.make("compare-thread-3"),
          ]);

          // Only clean worktree (compare-2) removed; dirty worktree (compare-3) preserved
          const removed = yield* Ref.get(harness.removedWorktrees);
          assert.deepStrictEqual(removed, ["/tmp/worktrees/compare-2"]);

          // Follow-up rejected after winner selection
          const followUpAfterWinner = yield* service
            .sendFollowUp({
              compareId: session.compareId,
              prompt: "One more thing",
            })
            .pipe(Effect.flip);
          assert.equal(followUpAfterWinner.code, "session_collapsed");
        }).pipe(Effect.provide(harness.layer)),
      );
    }),
);

it.effect("serializes local mode target turns to prevent concurrent file-write races", () =>
  Effect.gen(function* () {
    const harness = yield* makeTestHarness({ isGitRepo: false });

    yield* Effect.scoped(
      Effect.gen(function* () {
        const service = yield* CompareSessionService.CompareSessionService;

        const session = yield* service.start({
          projectId,
          prompt: "Refactor utils",
          targets: [TARGET_CLAUDE, TARGET_OLLAMA],
          envMode: "local",
        });

        const launches = yield* Ref.get(harness.launches);
        assert.equal(launches.length, 2);
        for (const launch of launches) {
          assert.equal(launch.workspaceStrategy.type, "root");
        }

        // Let the background fiber run target 1, then complete target 1 before target 2 starts.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(harness.sends)).length, 1);

        const [first, second] = session.rounds[0]!.responses;
        yield* harness.completeThread(first!.threadId);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* Ref.get(harness.sends)).length, 2);

        yield* harness.completeThread(second!.threadId);
        yield* Effect.yieldNow;

        assert.equal(yield* Ref.get(harness.maxConcurrentLocalTurns), 1);
      }).pipe(Effect.provide(harness.layer)),
    );
  }),
);
