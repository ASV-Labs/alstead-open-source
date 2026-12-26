import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type AgentBoardSnapshot,
  type BoardCard,
} from "@alstead/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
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

it.effect(
  "parks startup recovery and kickDispatch behind ServerActivation until recovery completes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-10T09:00:00.000Z";
      yield* sql`
      INSERT INTO agent_board_agents (agent_id, data_json, created_at, updated_at)
      VALUES (
        'agent:boot',
        ${JSON.stringify({
          id: "agent:boot",
          name: "BootAgent",
          job: "Worker",
          instructions: "",
          face: { shape: "blob", color: "#3fae96" },
          modelSelection: model,
          defaultPermissionMode: "full-access",
          projectIds: [project],
          autoPickup: false,
          paused: false,
          retired: false,
          templateKey: null,
          createdAt: now,
          updatedAt: now,
        })},
        ${now},
        ${now}
      )
    `;
      yield* sql`
      INSERT INTO agent_board_cards (card_id, project_id, agent_id, status, data_json, created_at, updated_at)
      VALUES (
        'card:boot-wedged',
        ${project},
        'agent:boot',
        'doing',
        ${JSON.stringify({
          id: "card:boot-wedged",
          projectId: project,
          title: "Wedged doing without thread",
          doneWhen: "done",
          notes: "",
          agentId: "agent:boot",
          status: "doing",
          waitingOn: null,
          permissionMode: null,
          startApproved: false,
          parentCardId: null,
          chainDepth: 0,
          sentBackCount: 0,
          blockedCount: 0,
          threadId: null,
          lastRunStatus: null,
          filedBy: { type: "user" },
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          completedAt: null,
        })},
        ${now},
        ${now}
      )
    `;

      const activation = yield* Deferred.make<void>();
      const harness = yield* makeHarness;
      const parkedLayer = Layer.provide(
        harness.layer,
        Layer.succeed(ServerActivation, Deferred.await(activation)),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // Before ServerActivation releases, nothing was dispatched and the wedged row was not touched.
          assert.equal((yield* Ref.get(harness.launches)).length, 0);
          assert.equal(
            cardNamed(yield* board.snapshot(), "Wedged doing without thread")?.threadId,
            null,
          );

          // Once recovery finishes and releases ServerActivation, the wedged doing card (threadId: null)
          // is recovered cleanly and launched!
          yield* Deferred.succeed(activation, undefined);
          const running = yield* waitFor(
            board,
            (s) =>
              cardNamed(s, "Wedged doing without thread")?.status === "doing" &&
              cardNamed(s, "Wedged doing without thread")?.threadId === "thread-1",
          );
          assert.equal(cardNamed(running, "Wedged doing without thread")?.threadId, "thread-1");
          assert.equal((yield* Ref.get(harness.launches)).length, 1);
        }).pipe(Effect.provide(parkedLayer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "fixes fast-child race with per-run watch tokens so run-2 is never dropped or settled by stale run-1",
  () =>
    Effect.gen(function* () {
      const run1End = yield* Deferred.make<string>();
      const run2End = yield* Deferred.make<string>();
      const childEnd = yield* Deferred.make<string>();
      const waitCalls = yield* Ref.make<
        ReadonlyArray<{ readonly threadId: string; readonly runId?: string }>
      >([]);
      const launchCount = yield* Ref.make(0);

      const layer = Layer.provideMerge(
        AgentBoardService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                Effect.map((n) => {
                  const threadId = ThreadId.make(`thread-${n}`);
                  const runId = RunId.make(`run-${n}`);
                  return {
                    threadId,
                    projection: { runs: [{ id: runId, status: "running" }] },
                    resumed: false,
                  } as never;
                }),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Effect.succeed({
                run: { id: RunId.make("run-1-resumed"), status: "running" },
              } as never),
            waitForThread: (input) =>
              Ref.update(waitCalls, (all) => [
                ...all,
                {
                  threadId: input.threadId,
                  ...(input.runId === undefined ? {} : { runId: input.runId }),
                },
              ]).pipe(
                Effect.andThen(
                  input.runId === "run-1-resumed"
                    ? Deferred.await(run2End).pipe(
                        Effect.map(
                          (status) =>
                            ({
                              threadId: input.threadId,
                              run: { id: input.runId, status },
                              timedOut: false,
                            }) as never,
                        ),
                      )
                    : input.threadId === "thread-2"
                      ? Deferred.await(childEnd).pipe(
                          Effect.map(
                            (status) =>
                              ({
                                threadId: input.threadId,
                                run: { id: input.runId, status },
                                timedOut: false,
                              }) as never,
                          ),
                        )
                      : Deferred.await(run1End).pipe(
                          Effect.map(
                            (status) =>
                              ({
                                threadId: input.threadId,
                                run: { id: input.runId, status },
                                timedOut: false,
                              }) as never,
                          ),
                        ),
                ),
              ),
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const lead = yield* hire(board, "Lead", "full-access");
          yield* hire(board, "Helper", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Parent", doneWhen: "done", agentId: lead.id },
          });
          const parentRunning = yield* waitFor(
            board,
            (s) => cardNamed(s, "Parent")?.status === "doing",
          );
          const parentThreadId = cardNamed(parentRunning, "Parent")!.threadId!;

          yield* board.fileCardFromThread({
            threadId: parentThreadId,
            forAgentName: "Helper",
            title: "Fast child",
            doneWhen: "done",
          });
          yield* waitFor(board, (s) => cardNamed(s, "Fast child")?.status === "doing");

          // Fast child finishes BEFORE run-1's watcher exits!
          yield* Deferred.succeed(childEnd, "completed");
          yield* waitFor(board, (s) => cardNamed(s, "Parent")?.status === "doing");

          // Resolving stale run-1 as failed MUST NOT clobber run-2!
          yield* Deferred.succeed(run1End, "failed");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(cardNamed(yield* board.snapshot(), "Parent")?.status, "doing");

          // Now run-2 finishes cleanly -> parent transitions to done!
          yield* Deferred.succeed(run2End, "completed");
          yield* waitFor(board, (s) => cardNamed(s, "Parent")?.status === "done");

          const waits = yield* Ref.get(waitCalls);
          assert.isTrue(waits.some((w) => w.threadId === "thread-1" && w.runId === "run-1"));
          assert.isTrue(
            waits.some((w) => w.threadId === "thread-1" && w.runId === "run-1-resumed"),
          );
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "tracks RestartContinuation without falsely failing a doing card while continuation is pending/running",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-10T09:00:00.000Z";
      const threadId = ThreadId.make("thread-restarted");
      const cutRunId = RunId.make("run-cut");
      const resumedRunId = RunId.make("run-continued");
      const continuedRunCreated = yield* Ref.make(false);
      const continuedRunDone = yield* Deferred.make<string>();

      // Seed a pending provider-runtime.continue outbox effect for thread-restarted.
      yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      )
      VALUES (
        'effect:restart-continuation:run-cut',
        'command:restart',
        ${threadId},
        'provider-runtime.continue',
        ${JSON.stringify({ type: "provider-runtime.continue", sourceRunId: cutRunId })},
        'pending',
        0,
        ${now},
        ${now},
        ${now}
      )
    `;

      const layer = Layer.provideMerge(
        AgentBoardService.layerWithOptions({ restartContinuationPollMs: 50 }),
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Effect.succeed({
                threadId,
                projection: { runs: [{ id: cutRunId, status: "running" }] },
                resumed: false,
              } as never),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () =>
              Ref.get(continuedRunCreated).pipe(
                Effect.map(
                  (created) =>
                    ({
                      runs: created
                        ? [
                            { id: cutRunId, status: "cancelled" },
                            {
                              id: resumedRunId,
                              status: "running",
                              restartContinuationOfRunId: cutRunId,
                            },
                          ]
                        : [{ id: cutRunId, status: "cancelled" }],
                    }) as never,
                ),
              ),
            waitForThread: (input) =>
              input.runId === resumedRunId
                ? Deferred.await(continuedRunDone).pipe(
                    Effect.map(
                      (status) =>
                        ({
                          threadId: input.threadId,
                          run: { id: resumedRunId, status },
                          timedOut: false,
                        }) as never,
                    ),
                  )
                : Effect.succeed({
                    threadId: input.threadId,
                    run: { id: cutRunId, status: "cancelled" },
                    timedOut: false,
                  } as never),
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const mira = yield* hire(board, "Mira", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Restartable card",
              doneWhen: "done",
              agentId: mira.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Restartable card")?.status === "doing");

          // Advance past a poll cycle while provider-runtime.continue is still pending: card stays doing!
          yield* TestClock.adjust("50 millis");
          assert.equal(cardNamed(yield* board.snapshot(), "Restartable card")?.status, "doing");

          // Now RestartContinuation creates run-continued and completes the effect.
          yield* Ref.set(continuedRunCreated, true);
          yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'succeeded'
          WHERE effect_id = 'effect:restart-continuation:run-cut'
        `;
          yield* TestClock.adjust("50 millis");
          assert.equal(cardNamed(yield* board.snapshot(), "Restartable card")?.status, "doing");

          // Resumed continuation run completes -> card becomes done with 0 blockedCount!
          yield* Deferred.succeed(continuedRunDone, "completed");
          const finished = yield* waitFor(
            board,
            (s) => cardNamed(s, "Restartable card")?.status === "done",
          );
          assert.equal(cardNamed(finished, "Restartable card")?.blockedCount, 0);
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "enforces per-card execution timeout, interrupts stalled thread, and frees the agent slot",
  () =>
    Effect.gen(function* () {
      const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
      const launchCount = yield* Ref.make(0);

      const layer = Layer.provideMerge(
        AgentBoardService.layerWithOptions({ cardExecutionTimeoutMs: 5_000, watchSliceMs: 2_000 }),
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                Effect.map(
                  (n) => ({ threadId: ThreadId.make(`thread-${n}`), resumed: false }) as never,
                ),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            interruptThread: (input) =>
              Ref.update(interrupts, (all) => [...all, input.threadId]).pipe(
                Effect.as({ type: "no_active_run" } as never),
              ),
            waitForThread: () => Effect.never,
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const mira = yield* hire(board, "Mira", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Stalled card",
              doneWhen: "done",
              agentId: mira.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Stalled card")?.status === "doing");

          // Queue a second card for the same agent.
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Queued card", doneWhen: "done", agentId: mira.id },
          });
          assert.equal(cardNamed(yield* board.snapshot(), "Queued card")?.status, "today");

          // Advance TestClock to trigger the 5s execution timeout.
          yield* TestClock.adjust("5 seconds");
          const afterTimeout = yield* waitFor(
            board,
            (s) =>
              cardNamed(s, "Stalled card")?.status === "waiting" &&
              cardNamed(s, "Queued card")?.status === "doing",
          );
          const stalled = cardNamed(afterTimeout, "Stalled card")!;
          assert.equal(stalled.waitingOn?.type, "you");
          assert.include(
            stalled.waitingOn?.type === "you" ? stalled.waitingOn.message : "",
            "timed out",
          );
          assert.deepEqual(yield* Ref.get(interrupts), ["thread-1"]);
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "does not hold board lock during slow launch I/O and falls back to root on non-git worktree failure",
  () =>
    Effect.gen(function* () {
      const slowStarted = yield* Deferred.make<void>();
      const releaseSlow = yield* Deferred.make<void>();
      const launchStrategies = yield* Ref.make<
        ReadonlyArray<{ readonly title: string; readonly strategy: string }>
      >([]);

      const layer = Layer.provideMerge(
        AgentBoardService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                yield* Ref.update(launchStrategies, (all) => [
                  ...all,
                  { title: input.title, strategy: input.workspaceStrategy.type },
                ]);
                if (input.title.includes("Slow card")) {
                  yield* Deferred.succeed(slowStarted, undefined);
                  yield* Deferred.await(releaseSlow);
                }
                if (
                  input.title.includes("Non-git card") &&
                  input.workspaceStrategy.type === "worktree"
                ) {
                  return yield* Effect.fail(
                    new ThreadLaunchService.ThreadLaunchError({
                      operation: "provision-worktree",
                      commandId: input.commandId,
                      projectId: input.projectId,
                      cause: new Error("fatal: not a git repository"),
                    }),
                  );
                }
                return {
                  threadId: ThreadId.make(`thread:${input.commandId}`),
                  resumed: false,
                } as never;
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            waitForThread: () => Effect.never,
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const slowAgent = yield* hire(board, "SlowAgent", "full-access");
          const fastAgent = yield* hire(board, "FastAgent", "full-access");

          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Slow card",
              doneWhen: "done",
              agentId: slowAgent.id,
            },
          });
          yield* Deferred.await(slowStarted);

          // While SlowAgent's launch is blocked, creating and launching FastAgent's card
          // succeeds immediately AND transparently falls back from worktree -> root!
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Non-git card",
              doneWhen: "done",
              agentId: fastAgent.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Non-git card")?.status === "doing");

          const recorded = yield* Ref.get(launchStrategies);
          assert.deepEqual(
            recorded.filter((r) => r.title.includes("Non-git card")).map((r) => r.strategy),
            ["worktree", "root"],
          );

          yield* Deferred.succeed(releaseSlow, undefined);
          yield* waitFor(board, (s) => cardNamed(s, "Slow card")?.status === "doing");
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "propagates cancellation depth-first to active running children when archiving a parent or retiring an agent",
  () =>
    Effect.gen(function* () {
      const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
      const launchCount = yield* Ref.make(0);

      const layer = Layer.provideMerge(
        AgentBoardService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                Effect.map(
                  (n) => ({ threadId: ThreadId.make(`thread-${n}`), resumed: false }) as never,
                ),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            interruptThread: (input) =>
              Ref.update(interrupts, (all) => [...all, input.threadId]).pipe(
                Effect.as({ type: "no_active_run" } as never),
              ),
            waitForThread: () => Effect.never,
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const lead = yield* hire(board, "Lead", "full-access");
          const mid = yield* hire(board, "Mid", "full-access");
          yield* hire(board, "Leaf", "full-access");

          // Build a 3-level chain: Root (thread-1) -> Child (thread-2) -> Grandchild (thread-3).
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Root", doneWhen: "done", agentId: lead.id },
          });
          const r1 = yield* waitFor(board, (s) => cardNamed(s, "Root")?.status === "doing");
          yield* board.fileCardFromThread({
            threadId: cardNamed(r1, "Root")!.threadId!,
            forAgentName: "Mid",
            title: "Child",
            doneWhen: "done",
          });
          const r2 = yield* waitFor(board, (s) => cardNamed(s, "Child")?.status === "doing");
          yield* board.fileCardFromThread({
            threadId: cardNamed(r2, "Child")!.threadId!,
            forAgentName: "Leaf",
            title: "Grandchild",
            doneWhen: "done",
          });
          const r3 = yield* waitFor(board, (s) => cardNamed(s, "Grandchild")?.status === "doing");
          const rootCard = cardNamed(r3, "Root")!;

          // Archive Root -> cascades depth-first to Grandchild (thread-3) and archives Child & Grandchild!
          const archived = yield* board.mutate({
            type: "moveCard",
            input: { id: rootCard.id, status: "archived" },
          });
          assert.equal(archived.snapshot.cards.length, 0);
          assert.deepEqual(yield* Ref.get(interrupts), ["thread-3"]);

          // Now start a running card on Mid and retire Mid -> interrupts its active thread!
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Active on Mid",
              doneWhen: "done",
              agentId: mid.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Active on Mid")?.status === "doing");
          const retired = yield* board.mutate({
            type: "retireAgent",
            input: { id: mid.id },
          });
          const retiredCard = cardNamed(retired.snapshot, "Active on Mid")!;
          assert.equal(retiredCard.status, "waiting");
          assert.equal(retiredCard.lastRunStatus, "cancelled");
          assert.isNull(retiredCard.agentId);
          assert.deepEqual(yield* Ref.get(interrupts), ["thread-3", "thread-4"]);
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("openAgentChat executes off-lock without blocking concurrent board mutations", () =>
  Effect.gen(function* () {
    const chatLaunchStarted = yield* Deferred.make<void>();
    const releaseChatLaunch = yield* Deferred.make<void>();

    const layer = Layer.provideMerge(
      AgentBoardService.layer,
      Layer.mergeAll(
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              if (input.title.includes("Chat")) {
                yield* Deferred.succeed(chatLaunchStarted, undefined);
                yield* Deferred.await(releaseChatLaunch);
              }
              return { threadId: ThreadId.make(`thread:${input.title}`), resumed: false } as never;
            }),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
          waitForThread: () => Effect.never,
        }),
        NodeCrypto.layer,
      ),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const pax = yield* hire(board, "Pax", "full-access");
        const chatFiber = yield* board
          .mutate({ type: "openAgentChat", input: { id: pax.id, projectId: project } })
          .pipe(Effect.forkChild);
        yield* Deferred.await(chatLaunchStarted);

        // Board mutations proceed immediately while openAgentChat is blocked in launch I/O!
        const created = yield* board.mutate({
          type: "createCard",
          input: { projectId: project, title: "Unblocked card", doneWhen: "done" },
        });
        assert.isDefined(cardNamed(created.snapshot, "Unblocked card"));

        yield* Deferred.succeed(releaseChatLaunch, undefined);
        const opened = yield* Fiber.join(chatFiber);
        assert.lengthOf(opened.snapshot.agents[0]?.chats ?? [], 1);
      }).pipe(Effect.provide(layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases agent reservation BEFORE kickDispatch on launch failure so next ready card starts immediately",
  () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = Layer.provideMerge(
        AgentBoardService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.update(attempts, (all) => [...all, input.title]).pipe(
                Effect.andThen(
                  input.title.includes("Broken card")
                    ? Effect.fail(new Error("401 invalid model key") as never)
                    : Effect.succeed({
                        threadId: ThreadId.make("thread-good"),
                        resumed: false,
                      } as never),
                ),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            waitForThread: () => Effect.never,
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const mira = yield* hire(board, "Mira", "full-access");
          yield* board.mutate({ type: "setAgentPaused", input: { id: mira.id, paused: true } });
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Broken card", doneWhen: "done", agentId: mira.id },
          });
          yield* TestClock.adjust("1 second");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Healthy card",
              doneWhen: "done",
              agentId: mira.id,
            },
          });
          // Unpause: Broken card fails to launch, releases reservation BEFORE kickDispatch,
          // and Healthy card immediately starts without stranding in today!
          yield* board.mutate({ type: "setAgentPaused", input: { id: mira.id, paused: false } });
          const after = yield* waitFor(
            board,
            (s) =>
              cardNamed(s, "Broken card")?.status === "waiting" &&
              cardNamed(s, "Healthy card")?.status === "doing",
          );
          assert.equal(cardNamed(after, "Healthy card")?.threadId, "thread-good");
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "persists activeRunId across restart and wakes parent reliably when retiring an agent with multiple doing siblings",
  () =>
    Effect.gen(function* () {
      const observedRestartWaitRunIds = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
      const launchCount = yield* Ref.make(0);
      const makeLayer = () =>
        Layer.provideMerge(
          AgentBoardService.layer,
          Layer.mergeAll(
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Ref.updateAndGet(launchCount, (n) => n + 1).pipe(
                  Effect.map(
                    (n) =>
                      ({
                        threadId: ThreadId.make(`thread-p-${n}`),
                        projection: { runs: [{ id: RunId.make(`run-p-${n}`), status: "running" }] },
                        resumed: false,
                      }) as never,
                  ),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              interruptThread: () => Effect.succeed({ type: "no_active_run" } as never),
              sendToThread: () =>
                Effect.succeed({
                  run: { id: RunId.make("run-resumed"), status: "running" },
                } as never),
              waitForThread: (input) =>
                Ref.update(observedRestartWaitRunIds, (all) => [...all, input.runId]).pipe(
                  Effect.andThen(Effect.never),
                ),
            }),
            NodeCrypto.layer,
          ),
        );

      // Scope 1: launch card with run-p-1, then close scope cleanly.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const lead = yield* hire(board, "Lead", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Persist runId card",
              doneWhen: "done",
              agentId: lead.id,
            },
          });
          yield* waitFor(board, (s) => cardNamed(s, "Persist runId card")?.status === "doing");
        }).pipe(Effect.provide(makeLayer())),
      );

      // Clear recorded wait calls and reopen in Scope 2 -> startup recovery MUST pass persisted run-p-1!
      yield* Ref.set(observedRestartWaitRunIds, []);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const waitedRunIds = yield* Ref.get(observedRestartWaitRunIds);
          assert.include(waitedRunIds, "run-p-1");

          // Also verify project-level permission clamping in fileCard:
          // set project mode to approval-required, file a child from a full-access card -> clamped to approval-required!
          const admin = yield* hire(board, "Admin", "full-access");
          yield* board.mutate({
            type: "setProjectMode",
            input: { projectId: project, permissionMode: "approval-required" },
          });
          yield* board.fileCardFromThread({
            threadId: ThreadId.make("thread-p-1"),
            forAgentName: "Admin",
            title: "Project clamped child",
            doneWhen: "done",
          });
          const snap = yield* board.snapshot();
          assert.equal(
            cardNamed(snap, "Project clamped child")?.permissionMode,
            "approval-required",
          );

          // Multi-sibling retireAgent: give WorkerA 2 doing child cards under a waiting parent,
          // retire WorkerA -> BOTH siblings cancel and parent wakes reliably with BOTH summaries preserved!
          yield* board.mutate({
            type: "setProjectMode",
            input: { projectId: project, permissionMode: "full-access" },
          });
          const lead2 = yield* hire(board, "Lead2", "full-access");
          const workerA = yield* hire(board, "WorkerA", "full-access");
          yield* board.mutate({
            type: "createCard",
            input: {
              projectId: project,
              title: "Multi-child parent",
              doneWhen: "done",
              agentId: lead2.id,
            },
          });
          const pRunning = yield* waitFor(
            board,
            (s) => cardNamed(s, "Multi-child parent")?.status === "doing",
          );
          const parentCard = cardNamed(pRunning, "Multi-child parent")!;
          const pThread = parentCard.threadId!;
          yield* board.fileCardFromThread({
            threadId: pThread,
            forAgentName: "WorkerA",
            title: "Sibling 1",
            doneWhen: "done",
          });
          yield* TestClock.adjust("1 second");
          yield* board.fileCardFromThread({
            threadId: pThread,
            forAgentName: "WorkerA",
            title: "Sibling 2",
            doneWhen: "done",
          });
          const afterSib1 = yield* waitFor(
            board,
            (s) => cardNamed(s, "Sibling 1")?.status === "doing",
          );
          const sib1Card = cardNamed(afterSib1, "Sibling 1")!;
          const sib2Card = cardNamed(afterSib1, "Sibling 2")!;
          // Pause Lead2 so we can deterministically observe parent waking to `today`,
          // and put both siblings into `doing` + parent into `waiting` on Sibling 1.
          yield* board.mutate({ type: "setAgentPaused", input: { id: lead2.id, paused: true } });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
          UPDATE agent_board_cards
          SET status = 'doing',
              data_json = ${JSON.stringify({ ...sib2Card, status: "doing", threadId: "thread-sib-2" })}
          WHERE card_id = ${sib2Card.id}
        `;
          yield* sql`
          UPDATE agent_board_cards
          SET status = 'waiting',
              data_json = ${JSON.stringify({
                ...parentCard,
                status: "waiting",
                waitingOn: { type: "card", cardId: sib1Card.id },
              })}
          WHERE card_id = ${parentCard.id}
        `;
          // Retire WorkerA -> cancels BOTH Sibling 1 and Sibling 2, wakes Multi-child parent with BOTH summaries!
          yield* board.mutate({ type: "retireAgent", input: { id: workerA.id } });
          const afterRetire = yield* board.snapshot();
          const sibling1 = cardNamed(afterRetire, "Sibling 1")!;
          const sibling2 = cardNamed(afterRetire, "Sibling 2")!;
          const parentAfter = cardNamed(afterRetire, "Multi-child parent")!;
          assert.equal(sibling1.status, "waiting");
          assert.equal(sibling1.lastRunStatus, "cancelled");
          assert.equal(sibling2.status, "waiting");
          assert.equal(sibling2.lastRunStatus, "cancelled");
          assert.equal(parentAfter.status, "today");
          assert.isNull(parentAfter.waitingOn);
          assert.include(parentAfter.notes, "Sibling 1");
          assert.include(parentAfter.notes, "Sibling 2");
        }).pipe(Effect.provide(makeLayer())),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "token-fences agent launch reservations and single-flights concurrent openAgentChat callers (MAJOR-3 & MAJOR-4)",
  () =>
    Effect.gen(function* () {
      const chatLaunchStarted = yield* Deferred.make<void>();
      const releaseChatLaunch = yield* Deferred.make<void>();
      const card2LaunchStarted = yield* Deferred.make<void>();
      const releaseCard2Launch = yield* Deferred.make<void>();
      const launchedTitles = yield* Ref.make<ReadonlyArray<string>>([]);
      const chatLaunchCount = yield* Ref.make(0);

      const layer = Layer.provideMerge(
        AgentBoardService.layer,
        Layer.mergeAll(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                yield* Ref.update(launchedTitles, (all) => [...all, input.title]);
                if (input.title.includes("Chat")) {
                  yield* Ref.update(chatLaunchCount, (n) => n + 1);
                  yield* Deferred.succeed(chatLaunchStarted, undefined);
                  yield* Deferred.await(releaseChatLaunch);
                  return {
                    threadId: ThreadId.make("thread:chat-single-flight"),
                    resumed: false,
                  } as never;
                }
                if (input.title.includes("Card 1")) {
                  return yield* new ThreadLaunchService.ThreadLaunchError({
                    operation: "create-thread",
                    commandId: input.commandId,
                    projectId: input.projectId,
                    cause: new Error("card 1 transient launch failure"),
                  });
                }
                if (input.title.includes("Card 2")) {
                  yield* Deferred.succeed(card2LaunchStarted, undefined);
                  yield* Deferred.await(releaseCard2Launch);
                  return { threadId: ThreadId.make("thread:card-2"), resumed: false } as never;
                }
                return {
                  threadId: ThreadId.make(`thread:${input.commandId}`),
                  resumed: false,
                } as never;
              }),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            waitForThread: () => Effect.never,
            getThreadShell: () => Effect.succeed(null),
          }),
          NodeCrypto.layer,
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const board = yield* AgentBoardService.AgentBoardService;
          const worker = yield* hire(board, "SoloWorker", "full-access");

          // MAJOR-4: Two concurrent openAgentChat calls launch ONLY ONCE and BOTH await the created chat.
          const caller1 = yield* Effect.forkChild(
            board.openAgentChat({ id: worker.id, projectId: project }),
          );
          yield* Deferred.await(chatLaunchStarted);
          const caller2 = yield* Effect.forkChild(
            board.openAgentChat({ id: worker.id, projectId: project }),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // Caller 2 must still be waiting while launch is in flight.
          assert.isUndefined(caller2.pollUnsafe());

          yield* Deferred.succeed(releaseChatLaunch, undefined);
          const [res1, res2] = yield* Effect.all([Fiber.join(caller1), Fiber.join(caller2)]);
          assert.equal(yield* Ref.get(chatLaunchCount), 1);
          const chat1 = res1.snapshot.agents.find((a) => a.id === worker.id)?.chats?.[0]?.threadId;
          const chat2 = res2.snapshot.agents.find((a) => a.id === worker.id)?.chats?.[0]?.threadId;
          assert.equal(chat1, "thread:chat-single-flight");
          assert.equal(chat2, "thread:chat-single-flight");

          // MAJOR-3: Card 1 fails launch -> releases reservation & immediately rekicks Card 2 (which blocks in flight).
          // Card 1's outer ensuring(releaseBatchReservations) MUST NOT evict Card 2's token-fenced agent reservation,
          // so Card 3 MUST NOT double-dispatch onto SoloWorker while Card 2 is still launching!
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Card 1", doneWhen: "done", agentId: worker.id },
          });
          yield* TestClock.adjust("1 second");
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Card 2", doneWhen: "done", agentId: worker.id },
          });
          yield* TestClock.adjust("1 second");
          yield* board.mutate({
            type: "createCard",
            input: { projectId: project, title: "Card 3", doneWhen: "done", agentId: worker.id },
          });
          yield* Deferred.await(card2LaunchStarted);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const titlesWhileCard2InFlight = yield* Ref.get(launchedTitles);
          assert.isFalse(titlesWhileCard2InFlight.some((t) => t.includes("Card 3")));

          yield* Deferred.succeed(releaseCard2Launch, undefined);
          const afterCard2 = yield* waitFor(
            board,
            (s) => cardNamed(s, "Card 2")?.status === "doing",
          );
          assert.equal(cardNamed(afterCard2, "Card 3")?.status, "today");
        }).pipe(Effect.provide(layer)),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("rejects reviewCard('accept') on an active 'doing' card", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const worker = yield* hire(board, "Ace", "auto");
        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Running card",
            doneWhen: "done",
            agentId: worker.id,
          },
        });
        const running = yield* waitFor(
          board,
          (s) => cardNamed(s, "Running card")?.status === "doing",
        );
        const card = cardNamed(running, "Running card")!;
        const exit = yield* Effect.exit(
          board.mutate({
            type: "reviewCard",
            input: { id: card.id, decision: "accept" },
          }),
        );
        assert.isTrue(exit._tag === "Failure");
        assert.equal(cardNamed(yield* board.snapshot(), "Running card")?.status, "doing");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("enforces the 24/day chat card cap even when cards filed today are archived", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const lead = yield* hire(board, "LeadCap", "auto");
        const helper = yield* hire(board, "HelperCap", "auto");
        yield* board.mutate({ type: "setAgentPaused", input: { id: helper.id, paused: true } });
        const opened = yield* board.openAgentChat({ id: lead.id, projectId: project });
        const chatThreadId = opened.snapshot.agents.find((a) => a.id === lead.id)!.chats![0]!
          .threadId;

        for (let i = 0; i < 24; i += 1) {
          yield* board.assignCardFromThread({
            threadId: chatThreadId,
            forAgentName: "HelperCap",
            title: `Archived #${i}`,
            doneWhen: "done",
          });
          const created = cardNamed(yield* board.snapshot(), `Archived #${i}`)!;
          yield* board.mutate({
            type: "moveCard",
            input: { id: created.id, status: "archived" },
          });
        }

        const exit = yield* Effect.exit(
          board.assignCardFromThread({
            threadId: chatThreadId,
            forAgentName: "HelperCap",
            title: "Card #25",
            doneWhen: "done",
          }),
        );
        assert.isTrue(exit._tag === "Failure");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("retireAgent archives queued 'today' child cards assigned to another agent", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const board = yield* AgentBoardService.AgentBoardService;
        const agentB = yield* hire(board, "AgentB", "full-access");
        const agentC = yield* hire(board, "AgentC", "full-access");
        yield* board.mutate({ type: "setAgentPaused", input: { id: agentC.id, paused: true } });
        yield* board.mutate({
          type: "createCard",
          input: {
            projectId: project,
            title: "Parent of B",
            doneWhen: "done",
            agentId: agentB.id,
          },
        });
        const running = yield* waitFor(
          board,
          (s) => cardNamed(s, "Parent of B")?.status === "doing",
        );
        const parentCard = cardNamed(running, "Parent of B")!;
        yield* board.fileCardFromThread({
          threadId: parentCard.threadId!,
          forAgentName: "AgentC",
          title: "Child of B",
          doneWhen: "done",
        });
        const sql = yield* SqlClient.SqlClient;
        // Put Parent of B back into doing (while its child stays queued in today for paused C).
        yield* sql`
          UPDATE agent_board_cards
          SET status = 'doing',
              data_json = ${JSON.stringify({ ...parentCard, status: "doing", waitingOn: null })}
          WHERE card_id = ${parentCard.id}
        `;
        yield* board.mutate({ type: "retireAgent", input: { id: agentB.id } });
        const rawChild = yield* sql<{ readonly status: string }>`
          SELECT status FROM agent_board_cards WHERE json_extract(data_json, '$.title') = 'Child of B'
        `;
        assert.equal(rawChild[0]?.status, "archived");
      }).pipe(Effect.provide(harness.layer)),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
