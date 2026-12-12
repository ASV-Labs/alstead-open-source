import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AgentBoardSnapshot,
  type BoardCard,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentBoardService from "./AgentBoardService.ts";

const project = ProjectId.make("project-alpha");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

interface Launch {
  readonly runtimeMode: string;
  readonly text: string;
  readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
}

/** A board whose threads finish only when the test says so. */
const makeHarness = Effect.gen(function* () {
  const launches = yield* Ref.make<ReadonlyArray<Launch>>([]);
  /** Messages the board queued into threads that already exist. */
  const sends = yield* Ref.make<
    ReadonlyArray<{ readonly threadId: string; readonly text: string }>
  >([]);
  /** Threads the owner deleted; every other launched thread exists. */
  const deleted = yield* Ref.make<ReadonlySet<string>>(new Set());
  const runEnds = yield* Ref.make<ReadonlyMap<string, Deferred.Deferred<string>>>(new Map());
  const runEnd = (threadId: string) =>
    Effect.gen(function* () {
      const existing = (yield* Ref.get(runEnds)).get(threadId);
      if (existing !== undefined) return existing;
      const created = yield* Deferred.make<string>();
      yield* Ref.update(runEnds, (map) => new Map([...map, [threadId, created]]));
      return created;
    });
  const layer = Layer.provideMerge(
    AgentBoardService.layer,
    Layer.mergeAll(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.updateAndGet(launches, (all) => [
            ...all,
            {
              runtimeMode: input.runtimeMode,
              text: input.initialMessage?.text ?? "",
              workspaceStrategy: input.workspaceStrategy,
            },
          ]).pipe(
            Effect.map((all) => ({ threadId: ThreadId.make(`thread-${all.length}`) }) as never),
          ),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Ref.get(deleted).pipe(
            Effect.map((gone) => (gone.has(threadId) ? null : ({ id: threadId } as never))),
          ),
        sendToThread: (input) =>
          Ref.update(sends, (all) => [...all, { threadId: input.threadId, text: input.text }]).pipe(
            Effect.as({} as never),
          ),
        waitForThread: (input) =>
          runEnd(input.threadId).pipe(
            Effect.flatMap(Deferred.await),
            Effect.map(
              (status) => ({ threadId: input.threadId, run: { status }, timedOut: false }) as never,
            ),
          ),
      }),
      NodeCrypto.layer,
    ),
  );
  const finish = (threadId: string, status = "completed") =>
    runEnd(threadId).pipe(Effect.flatMap((d) => Deferred.succeed(d, status)));
  const deleteThread = (threadId: string) =>
    Ref.update(deleted, (gone) => new Set([...gone, threadId]));
  return { layer, launches, sends, finish, deleteThread };
});

const waitFor = (
  board: AgentBoardService.AgentBoardService["Service"],
  predicate: (snapshot: AgentBoardSnapshot) => boolean,
) =>
  board.subscribe().pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));

const cardNamed = (snapshot: AgentBoardSnapshot, title: string): BoardCard | undefined =>
  snapshot.cards.find((card) => card.title === title);

it.effect("runs a card as a thread, then waits for review, then accepts it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;

        const { snapshot } = yield* board.mutate({
          type: "upsertAgent",
          input: {
            name: "Mira",
            job: "Researches and writes briefs",
            face: { shape: "blob", color: "#3fae96" },
            modelSelection: model,
            defaultPermissionMode: "auto",
            projectIds: [project],
          },
        });
        const mira = snapshot.agents[0]!;
        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Compare providers",
            doneWhen: "a table",
            agentId: mira.id,
          },
        });

        const running = yield* waitFor(
          board,
          (s) => cardNamed(s, "Compare providers")?.status === "doing",
        );
        assert.equal(cardNamed(running, "Compare providers")?.threadId, "thread-1");
        const [launch] = yield* Ref.get(harness.launches);
        assert.equal(launch?.runtimeMode, "auto");
        assert.include(launch?.text ?? "", "Done when: a table");

        yield* harness.finish("thread-1");
        const review = yield* waitFor(
          board,
          (s) => cardNamed(s, "Compare providers")?.status === "waiting",
        );
        assert.deepInclude(cardNamed(review, "Compare providers")?.waitingOn ?? {}, {
          type: "you",
          reason: "review",
        });

        const card = cardNamed(review, "Compare providers")!;
        const accepted = yield* board.mutate({
          type: "reviewCard",
          input: { id: card.id, decision: "accept" },
        });
        assert.equal(cardNamed(accepted.snapshot, "Compare providers")?.status, "done");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("holds a Supervised card for Start and lets Full access close its own card", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const { snapshot } = yield* board.mutate({
          type: "upsertAgent",
          input: {
            name: "Rhea",
            job: "CTO",
            face: { shape: "peak", color: "#d96aa0" },
            modelSelection: model,
            defaultPermissionMode: "approval-required",
            projectIds: [project],
          },
        });
        const rhea = snapshot.agents[0]!;
        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Check drift",
            doneWhen: "a report",
            agentId: rhea.id,
          },
        });
        const held = yield* waitFor(
          board,
          (s) => cardNamed(s, "Check drift")?.status === "waiting",
        );
        assert.deepInclude(cardNamed(held, "Check drift")?.waitingOn ?? {}, { reason: "start" });
        assert.equal((yield* Ref.get(harness.launches)).length, 0);

        const card = cardNamed(held, "Check drift")!;
        yield* board.mutate({
          type: "updateCard",
          input: { id: card.id, permissionMode: "full-access" },
        });
        yield* board.mutate({ type: "startCard", input: { id: card.id } });
        yield* waitFor(board, (s) => cardNamed(s, "Check drift")?.status === "doing");
        assert.equal((yield* Ref.get(harness.launches))[0]?.runtimeMode, "full-access");
        yield* harness.finish("thread-1");
        yield* waitFor(board, (s) => cardNamed(s, "Check drift")?.status === "done");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const hire = (
  board: AgentBoardService.AgentBoardService["Service"],
  name: string,
  mode: "auto" | "full-access" = "full-access",
) =>
  board
    .mutate({
      type: "upsertAgent",
      input: {
        name,
        job: `${name}'s job`,
        face: { shape: "blob", color: "#3fae96" },
        modelSelection: model,
        defaultPermissionMode: mode,
        projectIds: [project],
      },
    })
    .pipe(Effect.map(({ snapshot }) => snapshot.agents.find((agent) => agent.name === name)!));

it.effect("opens one chat per agent and project, and starts a new one if it was deleted", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const pax = yield* hire(board, "Pax");

        const opened = yield* board.mutate({
          type: "openAgentChat",
          input: { id: pax.id, projectId: project },
        });
        assert.deepEqual(opened.snapshot.agents[0]?.chats, [
          { projectId: project, threadId: ThreadId.make("thread-1") },
        ]);
        const [launch] = yield* Ref.get(harness.launches);
        assert.include(launch?.text ?? "", "your chat with the owner");
        assert.include(launch?.text ?? "", "board_assign_card");

        // Opening it again reuses the thread: no second launch, no second turn.
        yield* board.mutate({ type: "openAgentChat", input: { id: pax.id, projectId: project } });
        assert.lengthOf(yield* Ref.get(harness.launches), 1);

        // Editing the agent keeps its chat.
        const edited = yield* board.mutate({
          type: "upsertAgent",
          input: {
            id: pax.id,
            name: "Pax",
            job: "Runs the project",
            face: pax.face,
            modelSelection: model,
            defaultPermissionMode: "full-access",
            projectIds: [project],
          },
        });
        assert.lengthOf(edited.snapshot.agents[0]?.chats ?? [], 1);

        yield* harness.deleteThread("thread-1");
        const reopened = yield* board.mutate({
          type: "openAgentChat",
          input: { id: pax.id, projectId: project },
        });
        assert.deepEqual(reopened.snapshot.agents[0]?.chats, [
          { projectId: project, threadId: ThreadId.make("thread-2") },
        ]);
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a chat hands cards to two agents at once and hears when each finishes", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const pax = yield* hire(board, "Pax");
        yield* hire(board, "Bea");
        yield* hire(board, "Tess", "auto");
        yield* board.mutate({ type: "openAgentChat", input: { id: pax.id, projectId: project } });
        const chat = ThreadId.make("thread-1");

        yield* board.assignCardFromThread({
          threadId: chat,
          forAgentName: "bea" as never,
          title: "Build the form" as never,
          doneWhen: "it submits" as never,
        });
        yield* board.assignCardFromThread({
          threadId: chat,
          forAgentName: "Tess" as never,
          title: "Test the form" as never,
          doneWhen: "tests pass" as never,
        });

        // Neither card waits on the other: both run.
        const running = yield* waitFor(
          board,
          (s) =>
            cardNamed(s, "Build the form")?.status === "doing" &&
            cardNamed(s, "Test the form")?.status === "doing",
        );
        const build = cardNamed(running, "Build the form")!;
        assert.equal(build.reportToThreadId, chat);
        assert.equal(build.chainDepth, 1);
        assert.deepEqual(build.filedBy, { type: "agent", agentId: pax.id });

        const read = yield* board.readBoardFromThread({ threadId: chat });
        assert.deepEqual(
          read.agents.map((agent) => [agent.name, agent.state, agent.workingOn]),
          [
            ["Bea", "working", "Build the form"],
            ["Pax", "idle", null],
            ["Tess", "working", "Test the form"],
          ],
        );

        // Bea is on Full access, so her card closes itself; Tess's waits for review.
        yield* harness.finish(build.threadId!);
        yield* waitFor(board, (s) => cardNamed(s, "Build the form")?.status === "done");
        yield* harness.finish(cardNamed(running, "Test the form")!.threadId!);
        yield* waitFor(board, (s) => cardNamed(s, "Test the form")?.status === "waiting");

        const sends = yield* Ref.get(harness.sends);
        assert.deepEqual(
          sends.map((send) => send.threadId),
          [chat, chat],
        );
        assert.include(sends[0]?.text ?? "", `Bea's card "Build the form" is done.`);
        assert.include(sends[1]?.text ?? "", "waiting for the owner's review");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("only an agent's chat can hand out cards, and not to itself or past its limit", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const pax = yield* hire(board, "Pax");
        // Paused, so the cards below stay in Today and count as unfinished.
        const bea = yield* hire(board, "Bea");
        yield* board.mutate({ type: "setAgentPaused", input: { id: bea.id, paused: true } });
        yield* board.mutate({ type: "openAgentChat", input: { id: pax.id, projectId: project } });
        const chat = ThreadId.make("thread-1");
        const assign = (threadId: ThreadId, forAgentName: string, title: string) =>
          board
            .assignCardFromThread({
              threadId,
              forAgentName: forAgentName as never,
              title: title as never,
              doneWhen: "done" as never,
            })
            .pipe(
              Effect.flip,
              Effect.map((error) => error.message),
            );

        assert.include(yield* assign(ThreadId.make("some-thread"), "Bea", "x"), "only from");
        assert.include(yield* assign(chat, "Pax", "x"), "can't file a card for itself");
        assert.include(yield* assign(chat, "Nobody", "x"), "No agent named Nobody");
        assert.include(
          yield* board.readBoardFromThread({ threadId: ThreadId.make("some-thread") }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          ),
          "isn't an agent's chat",
        );

        for (let index = 0; index < 12; index++) {
          yield* board.assignCardFromThread({
            threadId: chat,
            forAgentName: "Bea" as never,
            title: `Card ${index}` as never,
            doneWhen: "done" as never,
          });
        }
        assert.include(yield* assign(chat, "Bea", "one too many"), "12 unfinished cards");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("launches board cards in isolated git worktrees instead of root (BUG-005)", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const mira = yield* hire(board, "Mira", "full-access");
        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Refactor auth",
            doneWhen: "tests pass",
            agentId: mira.id,
          },
        });
        yield* waitFor(board, (s) => cardNamed(s, "Refactor auth")?.status === "doing");
        const [launch] = yield* Ref.get(harness.launches);
        assert.equal(launch?.workspaceStrategy.type, "worktree");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "clamps child card permissionMode monotonically so a supervised agent cannot escalate to full-access (SEC-007)",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const { snapshot: supervisedSnap } = yield* board.mutate({
            type: "upsertAgent",
            input: {
              name: "Supervised",
              job: "Restricted agent",
              face: { shape: "blob", color: "#3fae96" },
              modelSelection: model,
              defaultPermissionMode: "approval-required",
              projectIds: [project],
            },
          });
          const supervised = supervisedSnap.agents.find((a) => a.name === "Supervised")!;
          yield* hire(board, "Admin", "full-access");

          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Parent task",
              doneWhen: "done",
              agentId: supervised.id,
            },
          });
          const held = yield* waitFor(
            board,
            (s) => cardNamed(s, "Parent task")?.status === "waiting",
          );
          const parent = cardNamed(held, "Parent task")!;
          yield* board.mutate({ type: "startCard", input: { id: parent.id } });
          const running = yield* waitFor(
            board,
            (s) => cardNamed(s, "Parent task")?.status === "doing",
          );
          const parentThreadId = cardNamed(running, "Parent task")!.threadId!;

          yield* board.fileCardFromThread({
            threadId: parentThreadId,
            forAgentName: "Admin",
            title: "Escalated child",
            doneWhen: "done",
          });

          const afterFile = yield* waitFor(
            board,
            (s) => cardNamed(s, "Escalated child")?.status === "waiting",
          );
          const child = cardNamed(afterFile, "Escalated child")!;
          // Child must be clamped to approval-required and held for user Start (never launched as full-access).
          assert.equal(child.permissionMode, "approval-required");
          assert.equal(child.startApproved, false);
          assert.deepInclude(child.waitingOn ?? {}, { type: "you", reason: "start" });
          assert.lengthOf(yield* Ref.get(harness.launches), 1);

          // Even after user starts the child, it launches in approval-required, never full-access.
          yield* board.mutate({ type: "startCard", input: { id: child.id } });
          yield* waitFor(board, (s) => cardNamed(s, "Escalated child")?.status === "doing");
          const launches = yield* Ref.get(harness.launches);
          assert.equal(launches[1]?.runtimeMode, "approval-required");
        }).pipe(Effect.provide(harness.layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "preserves in-flight doing cards across clean server shutdown instead of marking them failed (BUG-002)",
  () =>
    Effect.gen(function* () {
      const harness1 = yield* makeHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const mira = yield* hire(board, "Mira", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Long running card",
              doneWhen: "complete",
              agentId: mira.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Long running card")?.status === "doing");
        }).pipe(Effect.provide(harness1.layer)),
      );

      // Re-open the board service against the same SQLite database after clean scope teardown.
      const harness2 = yield* makeHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const snap = yield* board.snapshot();
          const persisted = cardNamed(snap, "Long running card")!;
          assert.equal(persisted.status, "doing");
          assert.equal(persisted.blockedCount, 0);
          assert.isNull(persisted.lastRunStatus);
        }).pipe(Effect.provide(harness2.layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "allows multi-child fan-out and wakes the parent when all children finish or a child fails/archives (BUG-004)",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const lead = yield* hire(board, "Lead", "full-access");
          yield* hire(board, "WorkerA", "full-access");
          yield* hire(board, "WorkerB", "full-access");

          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Fan-out parent",
              doneWhen: "both subtasks handled",
              agentId: lead.id,
            },
          });
          const parentRunning = yield* waitFor(
            board,
            (s) => cardNamed(s, "Fan-out parent")?.status === "doing",
          );
          const parentThreadId = cardNamed(parentRunning, "Fan-out parent")!.threadId!;

          // File TWO child cards from the same running parent without rejecting the 2nd card.
          yield* board.fileCardFromThread({
            threadId: parentThreadId,
            forAgentName: "WorkerA",
            title: "Child One",
            doneWhen: "part 1",
          });
          yield* board.fileCardFromThread({
            threadId: parentThreadId,
            forAgentName: "WorkerB",
            title: "Child Two",
            doneWhen: "part 2",
          });

          const childrenRunning = yield* waitFor(
            board,
            (s) =>
              cardNamed(s, "Child One")?.status === "doing" &&
              cardNamed(s, "Child Two")?.status === "doing",
          );
          const childOne = cardNamed(childrenRunning, "Child One")!;
          const childTwo = cardNamed(childrenRunning, "Child Two")!;
          assert.equal(cardNamed(childrenRunning, "Fan-out parent")?.status, "waiting");

          // Completing Child One while Child Two is still running keeps parent waiting on Child Two.
          yield* harness.finish(childOne.threadId!, "completed");
          const afterFirst = yield* waitFor(
            board,
            (s) => cardNamed(s, "Child One")?.status === "done",
          );
          assert.equal(cardNamed(afterFirst, "Fan-out parent")?.status, "waiting");
          assert.deepEqual(cardNamed(afterFirst, "Fan-out parent")?.waitingOn, {
            type: "card",
            cardId: childTwo.id,
          });

          // When Child Two FAILS (non-done terminal state), parent is NOT orphaned — it wakes!
          yield* harness.finish(childTwo.threadId!, "failed");
          const parentWoken = yield* waitFor(
            board,
            (s) => cardNamed(s, "Fan-out parent")?.status === "doing",
          );
          const wokenParent = cardNamed(parentWoken, "Fan-out parent")!;
          assert.include(wokenParent.notes, '[Done by WorkerA: "Child One"');
          assert.include(wokenParent.notes, '[Failed (WorkerB, failed): "Child Two"');
        }).pipe(Effect.provide(harness.layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("wakes a waiting parent when its child card is archived (BUG-004)", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const lead = yield* hire(board, "Lead", "full-access");
        const helper = yield* hire(board, "Helper", "full-access");
        yield* board.mutate({ type: "setAgentPaused", input: { id: helper.id, paused: true } });

        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Parent waiting on archived child",
            doneWhen: "done",
            agentId: lead.id,
          },
        });
        const running = yield* waitFor(
          board,
          (s) => cardNamed(s, "Parent waiting on archived child")?.status === "doing",
        );
        const parentThreadId = cardNamed(running, "Parent waiting on archived child")!.threadId!;
        yield* board.fileCardFromThread({
          threadId: parentThreadId,
          forAgentName: "Helper",
          title: "Abandoned child",
          doneWhen: "done",
        });
        const waiting = yield* waitFor(
          board,
          (s) => cardNamed(s, "Parent waiting on archived child")?.status === "waiting",
        );
        const child = cardNamed(waiting, "Abandoned child")!;

        yield* board.mutate({
          type: "moveCard",
          input: { id: child.id, status: "archived" },
        });

        const resumed = yield* waitFor(
          board,
          (s) => cardNamed(s, "Parent waiting on archived child")?.status === "doing",
        );
        assert.include(
          cardNamed(resumed, "Parent waiting on archived child")?.notes ?? "",
          '[Archived (Helper): "Abandoned child"',
        );
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
