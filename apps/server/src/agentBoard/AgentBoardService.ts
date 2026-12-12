import {
  Agent,
  AgentBoardError,
  AgentId,
  BoardCard,
  BoardCardId,
  CommandId,
  MessageId,
  ProjectId,
  type ThreadId,
  type AgentBoardMutation,
  type AgentBoardMutationResult,
  type AgentBoardSnapshot,
  type AgentOpenChatInput,
  type AgentPermissionMode,
  type AgentRetireInput,
  type AgentSetPausedInput,
  type AgentUpsertInput,
  type BoardAssignCardInput,
  type BoardCardCreateInput,
  type BoardCardMoveInput,
  type BoardCardReviewInput,
  type BoardCardRunStatus,
  type BoardCardStartInput,
  type BoardCardUpdateInput,
  type BoardFileCardInput,
  type BoardProjectSetModeInput,
  type BoardProjectSetting,
  type BoardReadResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  cardPrompt,
  chatPrompt,
  chatReport,
  effectivePermissionMode,
  findAgentChat,
  isPendingChildCard,
  minPermissionMode,
  outcomeForRun,
  planDispatch,
  readBoardForProject,
  validateAssignFromChat,
  validateFileCard,
  validateSendBack,
  type BoardState,
  type CardPatch,
} from "./boardRules.ts";

/**
 * Agents and their work board.
 *
 * Mutations write rows, then kick one dispatch pass. The pass asks
 * `planDispatch` what may start and launches each card as an ordinary
 * Workshop thread on the agent's provider, model and permission mode. A
 * watcher waits for that thread's run to end and moves the card. Nothing here
 * polls a model: no ready card, no provider call.
 */
export class AgentBoardService extends Context.Service<
  AgentBoardService,
  {
    readonly snapshot: () => Effect.Effect<AgentBoardSnapshot, AgentBoardError>;
    /** Emits the whole board on subscribe and again after every change. */
    readonly subscribe: () => Stream.Stream<AgentBoardSnapshot, AgentBoardError>;
    readonly upsertAgent: (
      input: AgentUpsertInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly setAgentPaused: (
      input: AgentSetPausedInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly retireAgent: (
      input: AgentRetireInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    /**
     * Makes sure the agent has a chat thread for the project and returns the board, where the
     * agent's `chats` now names it. Starts the thread, and one turn, only the first time.
     */
    readonly openAgentChat: (
      input: AgentOpenChatInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly createCard: (
      input: BoardCardCreateInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly updateCard: (
      input: BoardCardUpdateInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly moveCard: (
      input: BoardCardMoveInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly startCard: (
      input: BoardCardStartInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly reviewCard: (
      input: BoardCardReviewInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    readonly setProjectMode: (
      input: BoardProjectSetModeInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    /** One entry point for every client change; routes to the methods above. */
    readonly mutate: (
      input: AgentBoardMutation,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    /** Agent-to-agent: called from the board_file_card MCP tool. */
    readonly fileCard: (
      input: BoardFileCardInput,
    ) => Effect.Effect<AgentBoardMutationResult, AgentBoardError>;
    /** The MCP form: finds the running card from the calling thread. */
    readonly fileCardFromThread: (input: {
      readonly threadId: ThreadId;
      readonly forAgentName: string;
      readonly title: string;
      readonly doneWhen: string;
      readonly notes?: string | undefined;
    }) => Effect.Effect<
      { readonly cardTitle: string; readonly assignedTo: string },
      AgentBoardError
    >;
    /** The board_read MCP tool: the board of the project the calling thread belongs to. */
    readonly readBoardFromThread: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<BoardReadResult, AgentBoardError>;
    /**
     * The board_assign_card MCP tool: an agent's chat hands a card to another agent. Unlike
     * `fileCard` nothing parks, so cards for different agents run at once, and the chat is told
     * when each finishes.
     */
    readonly assignCardFromThread: (
      input: BoardAssignCardInput & { readonly threadId: ThreadId },
    ) => Effect.Effect<
      { readonly cardTitle: string; readonly assignedTo: string },
      AgentBoardError
    >;
  }
>()("t3/agentBoard/AgentBoardService") {}

const isAgentBoardError = Schema.is(AgentBoardError);
const boardError = (message: string, cause?: unknown) =>
  new AgentBoardError({ message, ...(cause === undefined ? {} : { cause }) });

// Agents and cards are stored as JSON text in `data_json`.
const AgentJson = Schema.fromJsonString(Agent);
const BoardCardJson = Schema.fromJsonString(BoardCard);
const decodeAgent = Schema.decodeUnknownEffect(AgentJson);
const encodeAgent = Schema.encodeEffect(AgentJson);
const decodeCard = Schema.decodeUnknownEffect(BoardCardJson);
const encodeCard = Schema.encodeEffect(BoardCardJson);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const TERMINAL: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
/** How long one wait call blocks before the watcher waits again. */
const WATCH_SLICE_MS = 10 * 60_000;

export const layer = Layer.effect(
  AgentBoardService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto.Crypto;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const changes = yield* PubSub.sliding<void>(1);
    const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
    // One writer at a time: mutations, dispatch passes and run outcomes all
    // read-modify-write the board, so they serialize here.
    const lock = yield* Semaphore.make(1);
    const watching = yield* Ref.make<ReadonlySet<string>>(new Set());

    const newId = (prefix: string) =>
      crypto.randomUUIDv4.pipe(
        Effect.map((uuid) => `${prefix}:${uuid}`),
        Effect.mapError((cause) => boardError("Could not generate an id.", cause)),
      );

    const loadState = Effect.fn("AgentBoardService.loadState")(function* () {
      const agentRows = yield* sql<{ readonly data_json: string }>`
        SELECT data_json FROM agent_board_agents ORDER BY created_at ASC, agent_id ASC
      `;
      const cardRows = yield* sql<{ readonly data_json: string }>`
        SELECT data_json FROM agent_board_cards
        WHERE status != 'archived'
        ORDER BY created_at ASC, card_id ASC
      `;
      const settingRows = yield* sql<{
        readonly project_id: string;
        readonly permission_mode: string | null;
      }>`
        SELECT project_id, permission_mode FROM agent_board_project_settings
      `;
      const agents = yield* Effect.forEach(agentRows, (row) => decodeAgent(row.data_json));
      const cards = yield* Effect.forEach(cardRows, (row) => decodeCard(row.data_json));
      const projectSettings: BoardProjectSetting[] = settingRows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        permissionMode:
          row.permission_mode === "approval-required" ||
          row.permission_mode === "auto" ||
          row.permission_mode === "full-access"
            ? row.permission_mode
            : null,
      }));
      return { agents, cards, projectSettings } satisfies BoardState;
    });

    const snapshot: AgentBoardService["Service"]["snapshot"] = () =>
      loadState().pipe(Effect.mapError((cause) => boardError("Could not read the board.", cause)));

    const writeAgent = Effect.fn("AgentBoardService.writeAgent")(function* (agent: Agent) {
      const encoded = yield* encodeAgent(agent);
      yield* sql`
        INSERT INTO agent_board_agents (agent_id, data_json, created_at, updated_at)
        VALUES (${agent.id}, ${encoded}, ${agent.createdAt}, ${agent.updatedAt})
        ON CONFLICT(agent_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
      `;
    });

    const writeCard = Effect.fn("AgentBoardService.writeCard")(function* (card: BoardCard) {
      const encoded = yield* encodeCard(card);
      yield* sql`
        INSERT INTO agent_board_cards (card_id, project_id, agent_id, status, data_json, created_at, updated_at)
        VALUES (${card.id}, ${card.projectId}, ${card.agentId}, ${card.status}, ${encoded},
          ${card.createdAt}, ${card.updatedAt})
        ON CONFLICT(card_id) DO UPDATE SET
          project_id = excluded.project_id,
          agent_id = excluded.agent_id,
          status = excluded.status,
          data_json = excluded.data_json,
          updated_at = excluded.updated_at
      `;
    });

    const patchCard = Effect.fn("AgentBoardService.patchCard")(function* (
      card: BoardCard,
      patch: CardPatch,
    ) {
      const updated: BoardCard = { ...card, ...patch, updatedAt: yield* nowIso };
      yield* writeCard(updated);
      return updated;
    });

    const findAgent = (state: BoardState, id: AgentId) =>
      state.agents.find((agent) => agent.id === id);
    const findCard = (state: BoardState, id: BoardCardId) =>
      state.cards.find((card) => card.id === id);

    const requireCard = (state: BoardState, id: BoardCardId) => {
      const card = findCard(state, id);
      return card === undefined
        ? Effect.fail(boardError("That card no longer exists."))
        : Effect.succeed(card);
    };
    const requireAgent = (state: BoardState, id: AgentId) => {
      const agent = findAgent(state, id);
      return agent === undefined
        ? Effect.fail(boardError("That agent no longer exists."))
        : Effect.succeed(agent);
    };

    /** Runs `body` under the board lock, then notifies and kicks a dispatch pass. */
    const mutate = <A, E>(
      label: string,
      body: (state: BoardState) => Effect.Effect<A, E>,
    ): Effect.Effect<AgentBoardMutationResult, AgentBoardError> =>
      lock
        .withPermits(1)(
          Effect.gen(function* () {
            const state = yield* loadState();
            yield* body(state);
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isAgentBoardError(cause) ? cause : boardError(`Could not ${label}.`, cause),
          ),
          Effect.andThen(notifyChanged),
          Effect.andThen(kickDispatch),
          Effect.andThen(snapshot()),
          Effect.map((snap) => ({ snapshot: snap })),
          Effect.withSpan(`AgentBoardService.${label.replaceAll(" ", "_")}`),
        );

    // ---- Running cards -------------------------------------------------------

    const finishRun = Effect.fn("AgentBoardService.finishRun")(function* (
      cardId: BoardCardId,
      runStatus: BoardCardRunStatus,
    ) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* loadState();
          const card = findCard(state, cardId);
          if (card === undefined || card.status !== "doing" || card.agentId === null) return;
          const agent = findAgent(state, card.agentId);
          if (agent === undefined) return;
          const mode = effectivePermissionMode(card, agent, state.projectSettings);
          const done = yield* patchCard(card, outcomeForRun(card, mode, runStatus, yield* nowIso));
          if (done.status === "done" || !isPendingChildCard(done)) {
            yield* wakeParent(state, done);
          }
          yield* reportToChat(state, done, agent.name);
        }),
      );
      yield* notifyChanged;
      yield* kickDispatch;
    });

    /**
     * Tells the agent chat that handed a card out that it finished. The message is queued, so it
     * starts a turn in the chat when the chat is idle. A chat that is gone is not an error.
     */
    const reportToChat = Effect.fn("AgentBoardService.reportToChat")(function* (
      state: BoardState,
      card: BoardCard,
      agentName: string,
    ) {
      const chatThreadId = card.reportToThreadId ?? null;
      if (chatThreadId === null) return;
      const chat = findAgentChat(state, chatThreadId);
      if (chat === undefined) return;
      const runKey = `${card.id}:${card.sentBackCount}:${card.blockedCount}:${card.updatedAt}`;
      yield* threadManagement
        .sendToThread({
          projectId: chat.projectId,
          commandId: CommandId.make(`agent-board-report:${runKey}`),
          threadId: chatThreadId,
          messageId: MessageId.make(`agent-board-report-message:${runKey}`),
          text: chatReport({ card, agentName }),
          attachments: [],
          modelSelection: chat.agent.modelSelection,
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Agent board could not report to the chat").pipe(
              Effect.annotateLogs({ cardId: card.id, chatThreadId, cause: String(cause) }),
            ),
          ),
        );
    });

    /**
     * Updates or wakes a waiting parent when one of its children reaches a terminal state
     * (`done`, `archived`, or `failed`/`blocked`). When a parent fanned out multiple children,
     * it stays parked until the last pending child settles.
     */
    const wakeParent = Effect.fn("AgentBoardService.wakeParent")(function* (
      state: BoardState,
      child: BoardCard,
    ) {
      if (child.parentCardId === null) return;
      const parent = findCard(state, child.parentCardId);
      if (
        parent === undefined ||
        parent.status !== "waiting" ||
        parent.waitingOn?.type !== "card"
      ) {
        return;
      }
      const agentName =
        child.agentId === null
          ? "Another agent"
          : (findAgent(state, child.agentId)?.name ?? "Another agent");
      const childSummary =
        child.status === "done"
          ? `[Done by ${agentName}: "${child.title}", thread ${child.threadId ?? "unknown"}]`
          : child.status === "archived"
            ? `[Archived (${agentName}): "${child.title}", thread ${child.threadId ?? "unknown"}]`
            : `[Failed (${agentName}, ${child.lastRunStatus ?? "failed"}): "${child.title}", thread ${child.threadId ?? "unknown"}]`;
      const updatedNotes = `${parent.notes}\n\n${childSummary}`.trim();
      const remainingPendingChild = state.cards.find(
        (candidate) =>
          candidate.parentCardId === parent.id &&
          candidate.id !== child.id &&
          isPendingChildCard(candidate),
      );
      if (remainingPendingChild !== undefined) {
        yield* patchCard(parent, {
          waitingOn: { type: "card", cardId: remainingPendingChild.id },
          notes: updatedNotes,
        });
        return;
      }
      yield* patchCard(parent, {
        status: "today",
        waitingOn: null,
        notes: updatedNotes,
      });
    });

    const watchRun = (cardId: BoardCardId, projectId: ProjectId, threadId: BoardCard["threadId"]) =>
      Effect.gen(function* () {
        if (threadId === null) return;
        const added = yield* Ref.modify(watching, (set) =>
          set.has(cardId) ? ([false, set] as const) : ([true, new Set([...set, cardId])] as const),
        );
        if (!added) return;
        yield* Effect.gen(function* () {
          while (true) {
            const result = yield* threadManagement.waitForThread({
              projectId,
              threadId,
              timeoutMs: WATCH_SLICE_MS,
            });
            if (result.timedOut) continue;
            const status = result.run?.status;
            const runStatus: BoardCardRunStatus =
              status !== undefined && TERMINAL.has(status)
                ? (status as BoardCardRunStatus)
                : "failed";
            yield* finishRun(cardId, runStatus);
            return;
          }
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            return Effect.logWarning("Agent board run watcher stopped").pipe(
              Effect.annotateLogs({ cardId, cause: String(cause) }),
              Effect.andThen(finishRun(cardId, "failed")),
            );
          }),
          Effect.ensuring(
            Ref.update(watching, (set) => new Set([...set].filter((id) => id !== cardId))),
          ),
        );
      }).pipe(Effect.forkIn(serviceScope), Effect.asVoid);

    const launchCard = Effect.fn("AgentBoardService.launchCard")(function* (
      state: BoardState,
      card: BoardCard,
    ) {
      const agentId = card.agentId;
      if (agentId === null) return;
      const agent = yield* requireAgent(state, agentId);
      const mode: AgentPermissionMode = effectivePermissionMode(card, agent, state.projectSettings);
      const finishedChildren = state.cards
        .filter((c) => c.parentCardId === card.id && c.status === "done")
        .map((c) => ({
          card: c,
          agentName: c.agentId === null ? "Agent" : (findAgent(state, c.agentId)?.name ?? "Agent"),
        }));
      const text = cardPrompt({ agent, card, finishedChildren });
      const runKey = `${card.id}:${card.sentBackCount}:${card.blockedCount}:${card.updatedAt}`;
      const commandId = CommandId.make(`agent-board:${runKey}`);
      const messageId = MessageId.make(`agent-board-message:${runKey}`);
      const startedAt = yield* nowIso;

      const threadId =
        card.threadId === null
          ? (yield* threadLaunch.launch({
              commandId,
              projectId: card.projectId,
              title: `${agent.name} · ${card.title}`,
              modelSelection: agent.modelSelection,
              runtimeMode: mode,
              interactionMode: "default",
              workspaceStrategy: { type: "worktree", baseRef: "HEAD", startFromOrigin: false },
              initialMessage: { messageId, text, attachments: [] },
              createdBy: "system",
              creationSource: "server",
            })).threadId
          : (yield* threadManagement.sendToThread({
              projectId: card.projectId,
              commandId,
              threadId: card.threadId,
              messageId,
              text,
              attachments: [],
              modelSelection: agent.modelSelection,
              mode: "queue",
              createdBy: "system",
              creationSource: "server",
            })) && card.threadId;

      const running = yield* patchCard(card, { status: "doing", waitingOn: null });
      const withThread: BoardCard = { ...running, threadId, startedAt };
      yield* writeCard(withThread);
      yield* watchRun(withThread.id, withThread.projectId, threadId);
    });

    const dispatchPass = Effect.fn("AgentBoardService.dispatchPass")(function* () {
      const launched = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* loadState();
          const plan = planDispatch(state);
          if (plan.pickups.length === 0 && plan.start.length === 0 && plan.awaitStart.length === 0)
            return 0;
          for (const pickup of plan.pickups) {
            const card = findCard(state, pickup.cardId);
            if (card !== undefined)
              yield* writeCard({ ...card, agentId: pickup.agentId, updatedAt: yield* nowIso });
          }
          for (const card of plan.awaitStart) {
            const current = findCard(state, card.id);
            if (current === undefined) continue;
            yield* patchCard(
              { ...current, agentId: card.agentId },
              {
                status: "waiting",
                waitingOn: {
                  type: "you",
                  reason: "start",
                  message: "Supervised: press Start when you want this to run.",
                },
              },
            );
          }
          for (const card of plan.start) {
            yield* launchCard(state, card).pipe(
              Effect.catchCause((cause) =>
                patchCard(card, {
                  status: "waiting",
                  waitingOn: {
                    type: "you",
                    reason: "failed",
                    message: "The card couldn't start. Check the agent's provider, then try again.",
                  },
                  blockedCount: card.blockedCount + 1,
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("Agent board card could not start").pipe(
                      Effect.annotateLogs({ cardId: card.id, cause: String(cause) }),
                    ),
                  ),
                ),
              ),
            );
          }
          return plan.pickups.length + plan.start.length + plan.awaitStart.length;
        }),
      );
      if (launched > 0) yield* notifyChanged;
    });

    // Every change kicks one pass in the background; the lock keeps passes from overlapping.
    const kickDispatch: Effect.Effect<void> = dispatchPass().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Agent board dispatch pass failed").pipe(
          Effect.annotateLogs({ cause: String(cause) }),
        ),
      ),
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );

    // ---- Service methods -----------------------------------------------------

    const subscribe: AgentBoardService["Service"]["subscribe"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(snapshot()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => snapshot())),
          );
        }),
      );

    const upsertAgent: AgentBoardService["Service"]["upsertAgent"] = (input) =>
      mutate("save the agent", (state) =>
        Effect.gen(function* () {
          const now = yield* nowIso;
          const existing = input.id === undefined ? undefined : findAgent(state, input.id);
          const id = existing?.id ?? input.id ?? AgentId.make(yield* newId("agent"));
          yield* writeAgent({
            id,
            name: input.name,
            job: input.job,
            instructions: input.instructions ?? existing?.instructions ?? "",
            face: input.face,
            modelSelection: input.modelSelection,
            defaultPermissionMode: input.defaultPermissionMode,
            projectIds: input.projectIds,
            autoPickup: input.autoPickup ?? existing?.autoPickup ?? false,
            paused: existing?.paused ?? false,
            retired: existing?.retired ?? false,
            templateKey: input.templateKey ?? existing?.templateKey ?? null,
            ...(existing?.chats === undefined ? {} : { chats: existing.chats }),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          });
        }),
      );

    const setAgentPaused: AgentBoardService["Service"]["setAgentPaused"] = (input) =>
      mutate("pause the agent", (state) =>
        Effect.gen(function* () {
          const agent = yield* requireAgent(state, input.id);
          yield* writeAgent({ ...agent, paused: input.paused, updatedAt: yield* nowIso });
        }),
      );

    const retireAgent: AgentBoardService["Service"]["retireAgent"] = (input) =>
      mutate("retire the agent", (state) =>
        Effect.gen(function* () {
          const agent = yield* requireAgent(state, input.id);
          yield* writeAgent({ ...agent, retired: true, paused: true, updatedAt: yield* nowIso });
          // Its cards that haven't started go back to unassigned.
          for (const card of state.cards) {
            if (
              card.agentId === agent.id &&
              (card.status === "today" || card.status === "waiting")
            ) {
              yield* patchCard({ ...card, agentId: null }, { status: "today", waitingOn: null });
            }
          }
        }),
      );

    const openAgentChat: AgentBoardService["Service"]["openAgentChat"] = (input) =>
      mutate("open the chat", (state) =>
        Effect.gen(function* () {
          const agent = yield* requireAgent(state, input.id);
          if (agent.retired) return yield* Effect.fail(boardError(`${agent.name} is retired.`));
          if (!agent.projectIds.includes(input.projectId)) {
            return yield* Effect.fail(boardError(`${agent.name} isn't on this project.`));
          }
          const chats = agent.chats ?? [];
          const existing = chats.find((chat) => chat.projectId === input.projectId);
          if (existing !== undefined) {
            // A chat the owner deleted is started again; any other chat is reused as it is.
            const shell = yield* threadManagement.getThreadShell(existing.threadId);
            if (shell !== null) return;
          }
          const now = yield* nowIso;
          const key = `${agent.id}:${input.projectId}:${now}`;
          const { threadId } = yield* threadLaunch.launch({
            commandId: CommandId.make(`agent-board-chat:${key}`),
            projectId: input.projectId,
            title: `${agent.name} · Chat`,
            modelSelection: agent.modelSelection,
            runtimeMode:
              state.projectSettings.find((setting) => setting.projectId === input.projectId)
                ?.permissionMode ?? agent.defaultPermissionMode,
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`agent-board-chat-message:${key}`),
              text: chatPrompt({ agent }),
              attachments: [],
            },
            createdBy: "system",
            creationSource: "server",
          });
          yield* writeAgent({
            ...agent,
            chats: [
              ...chats.filter((chat) => chat.projectId !== input.projectId),
              { projectId: input.projectId, threadId },
            ],
            updatedAt: now,
          });
        }),
      );

    /** The project a thread works in on the board: an agent's chat, or a card's thread. */
    const boardProjectOfThread = (state: BoardState, threadId: ThreadId) =>
      findAgentChat(state, threadId)?.projectId ??
      state.cards.find((card) => card.threadId === threadId)?.projectId;

    const readBoardFromThread: AgentBoardService["Service"]["readBoardFromThread"] = (input) =>
      Effect.gen(function* () {
        const state = yield* snapshot();
        const projectId = boardProjectOfThread(state, input.threadId);
        if (projectId === undefined) {
          return yield* Effect.fail(
            boardError("This thread isn't an agent's chat or a board card's thread."),
          );
        }
        return readBoardForProject(state, projectId);
      });

    const assignCardFromThread: AgentBoardService["Service"]["assignCardFromThread"] = (input) =>
      mutate("hand out the card", (state) =>
        Effect.gen(function* () {
          const chat = findAgentChat(state, input.threadId);
          if (chat === undefined) {
            return yield* Effect.fail(
              boardError(
                "board_assign_card works only from an agent's chat. From a card's thread, use board_file_card.",
              ),
            );
          }
          const now = yield* DateTime.now;
          const check = validateAssignFromChat({
            chatAgent: chat.agent,
            chatThreadId: input.threadId,
            projectId: chat.projectId,
            forAgentName: input.forAgentName,
            state,
            dayAgo: DateTime.formatIso(DateTime.subtract(now, { hours: 24 })),
          });
          if (!check.ok) return yield* Effect.fail(boardError(check.message));
          const createdAt = DateTime.formatIso(now);
          const chatEffective: AgentPermissionMode =
            state.projectSettings.find((setting) => setting.projectId === chat.projectId)
              ?.permissionMode ?? chat.agent.defaultPermissionMode;
          const assignedPermissionMode = minPermissionMode(
            chatEffective,
            check.value.defaultPermissionMode,
          );
          yield* writeCard({
            id: BoardCardId.make(yield* newId("card")),
            projectId: chat.projectId,
            title: input.title,
            doneWhen: input.doneWhen,
            notes: input.notes ?? "",
            agentId: check.value.id,
            status: "today",
            waitingOn: null,
            // Monotonically clamped so a chat agent can never widen access past its own ceiling.
            permissionMode: assignedPermissionMode,
            startApproved: false,
            parentCardId: null,
            // One hop already: the chat's agent handed this on.
            chainDepth: 1,
            sentBackCount: 0,
            blockedCount: 0,
            threadId: null,
            lastRunStatus: null,
            filedBy: { type: "agent", agentId: chat.agent.id },
            reportToThreadId: input.threadId,
            createdAt,
            updatedAt: createdAt,
            startedAt: null,
            completedAt: null,
          });
        }),
      ).pipe(Effect.as({ cardTitle: input.title, assignedTo: input.forAgentName }));

    const createCard: AgentBoardService["Service"]["createCard"] = (input) =>
      mutate("create the card", (state) =>
        Effect.gen(function* () {
          if (input.agentId != null) yield* requireAgent(state, input.agentId);
          const now = yield* nowIso;
          yield* writeCard({
            id: BoardCardId.make(yield* newId("card")),
            projectId: input.projectId,
            title: input.title,
            doneWhen: input.doneWhen,
            notes: input.notes ?? "",
            agentId: input.agentId ?? null,
            status: "today",
            waitingOn: null,
            permissionMode: input.permissionMode ?? null,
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
            startedAt: null,
            completedAt: null,
          });
        }),
      );

    const updateCard: AgentBoardService["Service"]["updateCard"] = (input) =>
      mutate("update the card", (state) =>
        Effect.gen(function* () {
          const card = yield* requireCard(state, input.id);
          if (input.agentId != null) yield* requireAgent(state, input.agentId);
          const reassigned = input.agentId !== undefined && input.agentId !== card.agentId;
          if (reassigned && card.status === "doing") {
            return yield* Effect.fail(
              boardError("Stop the running card before giving it to another agent."),
            );
          }
          yield* writeCard({
            ...card,
            title: input.title ?? card.title,
            doneWhen: input.doneWhen ?? card.doneWhen,
            notes: input.notes ?? card.notes,
            agentId: input.agentId === undefined ? card.agentId : input.agentId,
            permissionMode:
              input.permissionMode === undefined ? card.permissionMode : input.permissionMode,
            // A new agent starts fresh: its own thread, its own Start.
            ...(reassigned
              ? {
                  status: "today" as const,
                  waitingOn: null,
                  threadId: null,
                  startApproved: false,
                  blockedCount: 0,
                }
              : {}),
            updatedAt: yield* nowIso,
          });
        }),
      );

    const moveCard: AgentBoardService["Service"]["moveCard"] = (input) =>
      mutate("move the card", (state) =>
        Effect.gen(function* () {
          const card = yield* requireCard(state, input.id);
          if (card.status === "doing") {
            return yield* Effect.fail(boardError("This card is running. Stop its thread first."));
          }
          const now = yield* nowIso;
          const moved = yield* patchCard(card, {
            status: input.status,
            waitingOn: null,
            completedAt: input.status === "done" ? now : card.completedAt,
          });
          if (moved.status === "done" || moved.status === "archived") {
            yield* wakeParent(state, moved);
          }
        }),
      );

    const startCard: AgentBoardService["Service"]["startCard"] = (input) =>
      mutate("start the card", (state) =>
        Effect.gen(function* () {
          const card = yield* requireCard(state, input.id);
          if (card.agentId === null)
            return yield* Effect.fail(boardError("Give the card to an agent first."));
          if (card.status === "doing" || card.status === "done") return;
          yield* patchCard(card, { status: "today", waitingOn: null, startApproved: true });
        }),
      );

    const reviewCard: AgentBoardService["Service"]["reviewCard"] = (input) =>
      mutate("review the card", (state) =>
        Effect.gen(function* () {
          const card = yield* requireCard(state, input.id);
          if (input.decision === "accept") {
            const done = yield* patchCard(card, {
              status: "done",
              waitingOn: null,
              completedAt: yield* nowIso,
            });
            yield* wakeParent(state, done);
            return;
          }
          const check = validateSendBack(card);
          if (!check.ok) return yield* Effect.fail(boardError(check.message));
          const note = input.note?.trim() ?? "";
          yield* patchCard(card, {
            status: "today",
            waitingOn: null,
            sentBackCount: check.value,
            notes: note.length > 0 ? `${card.notes}\n\n[Sent back: ${note}]`.trim() : card.notes,
          });
        }),
      );

    const setProjectMode: AgentBoardService["Service"]["setProjectMode"] = (input) =>
      mutate("set the project's permission mode", () =>
        sql`
          INSERT INTO agent_board_project_settings (project_id, permission_mode)
          VALUES (${input.projectId}, ${input.permissionMode})
          ON CONFLICT(project_id) DO UPDATE SET permission_mode = excluded.permission_mode
        `.pipe(Effect.asVoid),
      );

    const fileCard: AgentBoardService["Service"]["fileCard"] = (input) =>
      mutate("file the card", (state) =>
        Effect.gen(function* () {
          const fromCard = yield* requireCard(state, input.fromCardId);
          const check = validateFileCard({ fromCard, forAgentName: input.forAgentName, state });
          if (!check.ok) return yield* Effect.fail(boardError(check.message));
          const now = yield* nowIso;
          const childId = BoardCardId.make(yield* newId("card"));
          const fromAgent =
            fromCard.agentId === null ? undefined : findAgent(state, fromCard.agentId);
          const parentEffective: AgentPermissionMode =
            fromAgent !== undefined
              ? effectivePermissionMode(fromCard, fromAgent, state.projectSettings)
              : (fromCard.permissionMode ??
                state.projectSettings.find((setting) => setting.projectId === fromCard.projectId)
                  ?.permissionMode ??
                "approval-required");
          const childPermissionMode = minPermissionMode(
            parentEffective,
            check.value.defaultPermissionMode,
          );
          yield* writeCard({
            id: childId,
            projectId: fromCard.projectId,
            title: input.title,
            doneWhen: input.doneWhen,
            notes: input.notes ?? "",
            agentId: check.value.id,
            status: "today",
            waitingOn: null,
            // Monotonically clamp to min(parentEffective, targetAgentDefault) so a supervised
            // agent can never escalate to full-access through a teammate.
            permissionMode: childPermissionMode,
            startApproved:
              childPermissionMode === "approval-required" ? false : fromCard.startApproved,
            parentCardId: fromCard.id,
            chainDepth: fromCard.chainDepth + 1,
            sentBackCount: 0,
            blockedCount: 0,
            threadId: null,
            lastRunStatus: null,
            filedBy: { type: "agent", agentId: fromCard.agentId ?? check.value.id },
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            completedAt: null,
          });
          // The asking card parks: its thread's turn ends, and the watcher
          // will see the run finish. Mark it waiting first so that finish
          // doesn't send it to review. If already waiting on an earlier child
          // from the same fan-out turn, keep it parked until all children settle.
          if (fromCard.status === "doing") {
            yield* patchCard(fromCard, {
              status: "waiting",
              waitingOn: { type: "card", cardId: childId },
            });
          }
        }),
      );

    const fileCardFromThread: AgentBoardService["Service"]["fileCardFromThread"] = (input) =>
      Effect.gen(function* () {
        const state = yield* snapshot();
        const fromCard = state.cards.find(
          (card) =>
            card.threadId === input.threadId &&
            (card.status === "doing" ||
              (card.status === "waiting" && card.waitingOn?.type === "card")),
        );
        if (fromCard === undefined) {
          return yield* Effect.fail(boardError("This thread isn't running a board card."));
        }
        const { forAgentName, title, doneWhen, notes } = input;
        yield* fileCard({
          fromCardId: fromCard.id,
          forAgentName: forAgentName as BoardFileCardInput["forAgentName"],
          title: title as BoardFileCardInput["title"],
          doneWhen: doneWhen as BoardFileCardInput["doneWhen"],
          ...(notes === undefined ? {} : { notes }),
        });
        return { cardTitle: title, assignedTo: forAgentName };
      });

    // Cards that were running when the server stopped get their watchers back.
    yield* Effect.gen(function* () {
      const state = yield* loadState();
      for (const card of state.cards) {
        if (card.status === "doing") yield* watchRun(card.id, card.projectId, card.threadId);
      }
      yield* kickDispatch;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Agent board startup failed").pipe(
          Effect.annotateLogs({ cause: String(cause) }),
        ),
      ),
      Effect.forkIn(serviceScope),
    );

    const mutateBoard: AgentBoardService["Service"]["mutate"] = (mutation) => {
      switch (mutation.type) {
        case "upsertAgent":
          return upsertAgent(mutation.input);
        case "setAgentPaused":
          return setAgentPaused(mutation.input);
        case "retireAgent":
          return retireAgent(mutation.input);
        case "openAgentChat":
          return openAgentChat(mutation.input);
        case "createCard":
          return createCard(mutation.input);
        case "updateCard":
          return updateCard(mutation.input);
        case "moveCard":
          return moveCard(mutation.input);
        case "startCard":
          return startCard(mutation.input);
        case "reviewCard":
          return reviewCard(mutation.input);
        case "setProjectMode":
          return setProjectMode(mutation.input);
      }
    };

    return AgentBoardService.of({
      mutate: mutateBoard,
      snapshot,
      subscribe,
      upsertAgent,
      setAgentPaused,
      retireAgent,
      openAgentChat,
      createCard,
      updateCard,
      moveCard,
      startCard,
      reviewCard,
      setProjectMode,
      fileCard,
      fileCardFromThread,
      readBoardFromThread,
      assignCardFromThread,
    });
  }),
);
