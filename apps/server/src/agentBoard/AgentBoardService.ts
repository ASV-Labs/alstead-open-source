// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  Agent,
  AgentBoardError,
  AgentId,
  BoardCard,
  BoardCardId,
  CommandId,
  MessageId,
  ProjectId,
  RunId,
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
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  cardPrompt,
  chatPrompt,
  chatReport,
  collectDescendantCardsDepthFirst,
  effectivePermissionMode,
  findAgentChat,
  isPendingChildCard,
  isWorktreeFallbackError,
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
>()("@alstead/server/agentBoard/AgentBoardService") {}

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
const DEFAULT_WATCH_SLICE_MS = 10 * 60_000;
/** Default upper bound for a single board card turn before the watchdog settles it. */
export const DEFAULT_CARD_EXECUTION_TIMEOUT_MS = 30 * 60_000;
/** Polling cadence while awaiting a pending `provider-runtime.continue` restart effect. */
const DEFAULT_RESTART_CONTINUATION_POLL_MS = 250;
/** Max concurrent card thread launches outside the board lock. */
const DISPATCH_LAUNCH_CONCURRENCY = 8;

export interface AgentBoardOptions {
  readonly cardExecutionTimeoutMs?: number;
  readonly watchSliceMs?: number;
  readonly restartContinuationPollMs?: number;
}

interface ActiveCardWatch {
  readonly token: symbol;
  readonly runId: RunId | null;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

interface LaunchReservation {
  readonly token: symbol;
  readonly card: BoardCard;
  readonly agent: Agent;
  readonly mode: AgentPermissionMode;
  readonly text: string;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly startedAt: string;
  readonly existingThreadId: ThreadId | null;
}

interface PendingThreadCancellation {
  readonly cardId: BoardCardId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | null;
  readonly reason: string;
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function hasGitDirectoryInAncestorsAsync(directory: string): Promise<boolean> {
  let current = NodePath.resolve(directory);
  for (let depth = 0; depth < 64; depth += 1) {
    if (await pathExistsAsync(NodePath.join(current, ".git"))) {
      return true;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

function extractRunIdFromLaunchResult(
  result: ThreadLaunchService.ThreadLaunchResult | undefined,
): RunId | null {
  const runs = result?.projection?.runs;
  if (!Array.isArray(runs) || runs.length === 0) return null;
  const active = runs.findLast((run) => !TERMINAL.has(run.status));
  return active?.id ?? runs.at(-1)?.id ?? null;
}

export const layerWithOptions = (options: AgentBoardOptions = {}) =>
  Layer.effect(
    AgentBoardService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const crypto = yield* Crypto.Crypto;
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const serviceScope = yield* Effect.scope;
      const changes = yield* PubSub.sliding<void>(1);
      const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
      const cardExecutionTimeoutMs = Math.max(
        1,
        Math.floor(options.cardExecutionTimeoutMs ?? DEFAULT_CARD_EXECUTION_TIMEOUT_MS),
      );
      const watchSliceMs = Math.max(1, Math.floor(options.watchSliceMs ?? DEFAULT_WATCH_SLICE_MS));
      const restartContinuationPollMs = Math.max(
        1,
        Math.floor(options.restartContinuationPollMs ?? DEFAULT_RESTART_CONTINUATION_POLL_MS),
      );
      // One DB writer at a time for short transactional read-modify-writes.
      // Slow thread provisioning / RPC I/O executes outside this lock.
      const lock = yield* Semaphore.make(1);
      const activeWatches = yield* Ref.make<ReadonlyMap<BoardCardId, ActiveCardWatch>>(new Map());
      // In-flight launch reservations prevent duplicate dispatch while slow thread
      // provisioning runs outside `lock`, without exposing `doing` with `threadId: null`.
      // Keyed by unique per-reservation symbol tokens so a late/raced cleanup from an
      // earlier attempt can never evict a newer reservation for the same card or agent.
      const launchingCards = yield* Ref.make<ReadonlyMap<BoardCardId, symbol>>(new Map());
      const launchingAgents = yield* Ref.make<ReadonlyMap<AgentId, symbol>>(new Map());
      // Per-(agentId, projectId) chat-opening single-flight gate so concurrent
      // `openAgentChat` callers await the in-flight launch and observe the created chat.
      const openingChats = yield* Ref.make<ReadonlyMap<string, Deferred.Deferred<void>>>(new Map());
      // Coalesces bursts of `kickDispatch` calls into a single serial Phase-1 reservation loop.
      const dispatchLoopState = yield* Ref.make<{
        readonly running: boolean;
        readonly dirty: boolean;
      }>({
        running: false,
        dirty: false,
      });
      // Bounds concurrent off-lock thread provisioning / launch I/O across all passes.
      const launchPermits = yield* Semaphore.make(DISPATCH_LAUNCH_CONCURRENCY);

      // Internal durable active-run correlation table (keeps BoardCard wire schema unchanged).
      yield* sql`
        CREATE TABLE IF NOT EXISTS agent_board_active_runs (
          card_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `.pipe(Effect.catchCause(() => Effect.void));

      const persistActiveRunId = (cardId: BoardCardId, runId: RunId | null) =>
        runId === null
          ? sql`DELETE FROM agent_board_active_runs WHERE card_id = ${cardId}`.pipe(
              Effect.asVoid,
              Effect.catchCause(() => Effect.void),
            )
          : nowIso.pipe(
              Effect.flatMap(
                (now) => sql`
                  INSERT INTO agent_board_active_runs (card_id, run_id, updated_at)
                  VALUES (${cardId}, ${runId}, ${now})
                  ON CONFLICT(card_id) DO UPDATE SET
                    run_id = excluded.run_id,
                    updated_at = excluded.updated_at
                `,
              ),
              Effect.asVoid,
              Effect.catchCause(() => Effect.void),
            );

      const deleteActiveRunId = (cardId: BoardCardId) =>
        sql`DELETE FROM agent_board_active_runs WHERE card_id = ${cardId}`.pipe(
          Effect.asVoid,
          Effect.catchCause(() => Effect.void),
        );

      const loadActiveRunIds = (): Effect.Effect<ReadonlyMap<BoardCardId, RunId>> =>
        sql<{ readonly card_id: string; readonly run_id: string }>`
          SELECT card_id, run_id FROM agent_board_active_runs
        `.pipe(
          Effect.map(
            (rows) =>
              new Map(
                rows.map((row) => [BoardCardId.make(row.card_id), RunId.make(row.run_id)] as const),
              ),
          ),
          Effect.catchCause(() => Effect.succeed(new Map<BoardCardId, RunId>())),
        );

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
        loadState().pipe(
          Effect.mapError((cause) => boardError("Could not read the board.", cause)),
        );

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

      /** Runs `body` atomically under the board lock and SQLite transaction, then notifies and kicks dispatch. */
      const mutate = <A, E>(
        label: string,
        body: (state: BoardState) => Effect.Effect<A, E>,
        afterCommit?: (result: A) => Effect.Effect<void>,
      ): Effect.Effect<AgentBoardMutationResult, AgentBoardError> =>
        lock
          .withPermits(1)(
            sql.withTransaction(
              Effect.gen(function* () {
                const state = yield* loadState();
                return yield* body(state);
              }),
            ),
          )
          .pipe(
            Effect.mapError((cause) =>
              isAgentBoardError(cause) ? cause : boardError(`Could not ${label}.`, cause),
            ),
            Effect.tap((result) => (afterCommit === undefined ? Effect.void : afterCommit(result))),
            Effect.andThen(notifyChanged),
            Effect.andThen(kickDispatch),
            Effect.andThen(snapshot()),
            Effect.map((snap) => ({ snapshot: snap })),
            Effect.withSpan(`AgentBoardService.${label.replaceAll(" ", "_")}`),
          );

      // ---- Running cards -------------------------------------------------------

      const stopWatchForCard = (cardId: BoardCardId) =>
        Effect.gen(function* () {
          const previous = yield* Ref.modify(activeWatches, (map) => {
            const existing = map.get(cardId);
            if (existing === undefined) return [undefined, map] as const;
            const next = new Map(map);
            next.delete(cardId);
            return [existing, next] as const;
          });
          if (previous?.fiber != null) {
            yield* Fiber.interrupt(previous.fiber);
          }
        });

      const interruptCardThread = (input: {
        readonly cardId: BoardCardId;
        readonly projectId: ProjectId;
        readonly threadId: ThreadId | null;
        readonly runId?: RunId | null;
        readonly reason: string;
      }): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (input.threadId === null) return;
          const now = yield* nowIso;
          yield* threadManagement
            .interruptThread({
              projectId: input.projectId,
              commandId: CommandId.make(`agent-board-interrupt:${input.cardId}:${now}`),
              threadId: input.threadId,
              ...(input.runId == null ? {} : { runId: input.runId }),
              reason: input.reason,
            })
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Agent board could not interrupt card thread").pipe(
                      Effect.annotateLogs({
                        cardId: input.cardId,
                        threadId: input.threadId,
                        cause: String(cause),
                      }),
                    ),
              ),
            );
        });

      const cancelCardsDepthFirst = (cancellations: ReadonlyArray<PendingThreadCancellation>) =>
        Effect.forEach(
          cancellations,
          (entry) =>
            Effect.gen(function* () {
              const watchedRunId = (yield* Ref.get(activeWatches)).get(entry.cardId)?.runId ?? null;
              yield* stopWatchForCard(entry.cardId);
              yield* interruptCardThread({
                cardId: entry.cardId,
                projectId: entry.projectId,
                threadId: entry.threadId,
                runId: watchedRunId,
                reason: entry.reason,
              });
            }),
          { concurrency: 1, discard: true },
        );

      const finishRun = Effect.fn("AgentBoardService.finishRun")(function* (
        cardId: BoardCardId,
        runStatus: BoardCardRunStatus,
        expectedWatchToken?: symbol,
        customFailureMessage?: string,
      ) {
        const settled = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (expectedWatchToken !== undefined) {
              const currentWatch = (yield* Ref.get(activeWatches)).get(cardId);
              if (currentWatch === undefined || currentWatch.token !== expectedWatchToken) {
                return null;
              }
            }
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const state = yield* loadState();
                const card = findCard(state, cardId);
                if (card === undefined || card.status !== "doing" || card.agentId === null) {
                  return null;
                }
                const agent = findAgent(state, card.agentId);
                if (agent === undefined) return null;
                const mode = effectivePermissionMode(card, agent, state.projectSettings);
                const done = yield* patchCard(
                  card,
                  outcomeForRun(card, mode, runStatus, yield* nowIso, customFailureMessage),
                );
                yield* deleteActiveRunId(card.id);
                if (done.status === "done" || !isPendingChildCard(done)) {
                  yield* wakeParent(state, done);
                }
                return { state, done, agentName: agent.name } as const;
              }),
            );
          }),
        );
        if (settled === null) return;
        yield* reportToChat(settled.state, settled.done, settled.agentName);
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

      const hasPendingRestartContinuationEffect = (threadId: ThreadId) =>
        sql<{ readonly effect_id: string }>`
        SELECT effect_id
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-runtime.continue'
          AND status IN ('pending', 'running')
        LIMIT 1
      `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.catchCause(() => Effect.succeed(false)),
        );

      const findRestartContinuationRunId = (
        threadId: ThreadId,
        cancelledRunId: RunId | null,
      ): Effect.Effect<RunId | null> =>
        threadManagement.getThreadRecords(threadId, ["runs"]).pipe(
          Effect.map((records) => {
            if (cancelledRunId !== null) {
              const explicit = records.runs.findLast(
                (candidate) => candidate.restartContinuationOfRunId === cancelledRunId,
              );
              if (explicit !== undefined) return explicit.id;
            }
            const active = records.runs.findLast(
              (candidate) => candidate.id !== cancelledRunId && !TERMINAL.has(candidate.status),
            );
            if (active !== undefined) return active.id;
            // Detect fast-completing queue.resume or continuation runs that already reached a
            // terminal status after the cancelled run so we never falsely settle as "cancelled".
            if (cancelledRunId !== null) {
              const cancelledRun = records.runs.find(
                (candidate) => candidate.id === cancelledRunId,
              );
              if (cancelledRun !== undefined) {
                const newer = records.runs.findLast(
                  (candidate) =>
                    candidate.id !== cancelledRunId &&
                    ((typeof candidate.ordinal === "number" &&
                      typeof cancelledRun.ordinal === "number" &&
                      candidate.ordinal > cancelledRun.ordinal) ||
                      (typeof candidate.requestedAt === "string" &&
                        typeof cancelledRun.requestedAt === "string" &&
                        candidate.requestedAt > cancelledRun.requestedAt)),
                );
                if (newer !== undefined) return newer.id;
              }
            }
            return null;
          }),
          Effect.catchCause(() => Effect.succeed(null)),
        );

      const watchRun = (
        cardId: BoardCardId,
        projectId: ProjectId,
        threadId: BoardCard["threadId"],
        initialRunId: RunId | null = null,
      ) =>
        Effect.gen(function* () {
          if (threadId === null) return;
          const token = Symbol(`watch:${cardId}`);
          type WatchDecision =
            | { readonly action: "skip" }
            | { readonly action: "start"; readonly superseded: Fiber.Fiber<void, never> | null };
          const decision = yield* Ref.modify(
            activeWatches,
            (map): readonly [WatchDecision, ReadonlyMap<BoardCardId, ActiveCardWatch>] => {
              const existing = map.get(cardId);
              if (
                existing !== undefined &&
                initialRunId !== null &&
                existing.runId === initialRunId
              ) {
                return [{ action: "skip" }, map];
              }
              const next = new Map(map);
              next.set(cardId, { token, runId: initialRunId, fiber: null });
              return [{ action: "start", superseded: existing?.fiber ?? null }, next];
            },
          );
          if (decision.action === "skip") return;
          if (decision.superseded !== null) {
            yield* Fiber.interrupt(decision.superseded);
          }

          const watchEffect = Effect.gen(function* () {
            let trackedRunId: RunId | null = initialRunId;
            const deadlineMs = DateTime.toEpochMillis(yield* DateTime.now) + cardExecutionTimeoutMs;
            while (true) {
              const remainingMs = deadlineMs - DateTime.toEpochMillis(yield* DateTime.now);
              if (remainingMs <= 0) {
                yield* Effect.logWarning("Agent board card execution timed out").pipe(
                  Effect.annotateLogs({
                    cardId,
                    threadId,
                    runId: trackedRunId,
                    cardExecutionTimeoutMs,
                  }),
                );
                yield* interruptCardThread({
                  cardId,
                  projectId,
                  threadId,
                  runId: trackedRunId,
                  reason: "Board card execution timed out.",
                });
                yield* finishRun(
                  cardId,
                  "failed",
                  token,
                  `The card timed out after ${Math.max(1, Math.round(cardExecutionTimeoutMs / 1000))}s without finishing.`,
                );
                return;
              }
              const sliceMs = Math.min(watchSliceMs, remainingMs);
              const awaited = yield* threadManagement
                .waitForThread({
                  projectId,
                  threadId,
                  ...(trackedRunId === null ? {} : { runId: trackedRunId }),
                  timeoutMs: sliceMs,
                })
                .pipe(Effect.timeoutOption(Duration.millis(remainingMs)));
              if (Option.isNone(awaited)) {
                yield* Effect.logWarning("Agent board card execution timed out").pipe(
                  Effect.annotateLogs({
                    cardId,
                    threadId,
                    runId: trackedRunId,
                    cardExecutionTimeoutMs,
                  }),
                );
                yield* interruptCardThread({
                  cardId,
                  projectId,
                  threadId,
                  runId: trackedRunId,
                  reason: "Board card execution timed out.",
                });
                yield* finishRun(
                  cardId,
                  "failed",
                  token,
                  `The card timed out after ${Math.max(1, Math.round(cardExecutionTimeoutMs / 1000))}s without finishing.`,
                );
                return;
              }
              const result = awaited.value;
              if (result.timedOut) continue;
              const status = result.run?.status;
              if (status === "cancelled") {
                const cancelledRunId = result.run?.id ?? trackedRunId;
                const continuationRunId = yield* findRestartContinuationRunId(
                  threadId,
                  cancelledRunId,
                );
                if (continuationRunId !== null && continuationRunId !== trackedRunId) {
                  trackedRunId = continuationRunId;
                  yield* persistActiveRunId(cardId, continuationRunId);
                  yield* Ref.update(activeWatches, (map) => {
                    const current = map.get(cardId);
                    if (current?.token !== token) return map;
                    const next = new Map(map);
                    next.set(cardId, { ...current, runId: continuationRunId });
                    return next;
                  });
                  continue;
                }
                if (yield* hasPendingRestartContinuationEffect(threadId)) {
                  const waitMs = Math.min(
                    restartContinuationPollMs,
                    Math.max(1, deadlineMs - DateTime.toEpochMillis(yield* DateTime.now)),
                  );
                  yield* Effect.sleep(Duration.millis(waitMs));
                  continue;
                }
              }
              const runStatus: BoardCardRunStatus =
                status !== undefined && TERMINAL.has(status)
                  ? (status as BoardCardRunStatus)
                  : "failed";
              yield* finishRun(cardId, runStatus, token);
              return;
            }
          }).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.void;
              return Effect.logWarning("Agent board run watcher stopped").pipe(
                Effect.annotateLogs({ cardId, cause: String(cause) }),
                Effect.andThen(
                  finishRun(cardId, "failed", token).pipe(
                    Effect.catchCause((finishCause) =>
                      Effect.logWarning("Agent board could not record failed card run").pipe(
                        Effect.annotateLogs({ cardId, cause: String(finishCause) }),
                      ),
                    ),
                  ),
                ),
              );
            }),
            Effect.ensuring(
              Ref.update(activeWatches, (map) => {
                if (map.get(cardId)?.token !== token) return map;
                const next = new Map(map);
                next.delete(cardId);
                return next;
              }),
            ),
          );

          const fiber = yield* Effect.forkIn(watchEffect, serviceScope);
          yield* Ref.update(activeWatches, (map) => {
            const current = map.get(cardId);
            if (current?.token !== token) return map;
            const next = new Map(map);
            next.set(cardId, { ...current, fiber });
            return next;
          });
        });

      const resolveInitialWorkspaceStrategy = (
        projectId: ProjectId,
      ): Effect.Effect<ThreadLaunchService.ThreadLaunchWorkspaceStrategy> =>
        sql<{ readonly workspace_root: string }>`
        SELECT workspace_root
        FROM projection_projects
        WHERE project_id = ${projectId}
        LIMIT 1
      `.pipe(
          Effect.flatMap(
            (rows): Effect.Effect<ThreadLaunchService.ThreadLaunchWorkspaceStrategy> => {
              const root = rows[0]?.workspace_root;
              if (root === undefined) {
                return Effect.succeed({
                  type: "worktree",
                  baseRef: "HEAD",
                  startFromOrigin: false,
                });
              }
              return Effect.promise(
                async (): Promise<ThreadLaunchService.ThreadLaunchWorkspaceStrategy> => {
                  if (
                    (await pathExistsAsync(root)) &&
                    !(await hasGitDirectoryInAncestorsAsync(root))
                  ) {
                    return { type: "root" };
                  }
                  return { type: "worktree", baseRef: "HEAD", startFromOrigin: false };
                },
              );
            },
          ),
          Effect.catchCause(() =>
            Effect.succeed<ThreadLaunchService.ThreadLaunchWorkspaceStrategy>({
              type: "worktree",
              baseRef: "HEAD",
              startFromOrigin: false,
            }),
          ),
        );

      const launchReservedCard = Effect.fn("AgentBoardService.launchReservedCard")(function* (
        reservation: LaunchReservation,
      ) {
        const { card, agent, mode, text, commandId, messageId, startedAt, existingThreadId } =
          reservation;
        const launchExit = yield* Effect.exit(
          Effect.gen(function* () {
            if (existingThreadId !== null) {
              const sent = yield* threadManagement.sendToThread({
                projectId: card.projectId,
                commandId,
                threadId: existingThreadId,
                messageId,
                text,
                attachments: [],
                modelSelection: agent.modelSelection,
                mode: "queue",
                createdBy: "system",
                creationSource: "server",
              });
              return {
                threadId: existingThreadId,
                runId: sent?.run?.id ?? null,
              } as const;
            }
            const initialStrategy = yield* resolveInitialWorkspaceStrategy(card.projectId);
            const launchWithStrategy = (
              workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
              launchCommandId: CommandId,
            ) =>
              threadLaunch.launch({
                commandId: launchCommandId,
                projectId: card.projectId,
                title: `${agent.name} · ${card.title}`,
                modelSelection: agent.modelSelection,
                runtimeMode: mode,
                interactionMode: "default",
                workspaceStrategy,
                initialMessage: { messageId, text, attachments: [] },
                createdBy: "system",
                creationSource: "server",
              });

            const launched = yield* launchWithStrategy(initialStrategy, commandId).pipe(
              Effect.catch((error) => {
                if (initialStrategy.type !== "worktree" || !isWorktreeFallbackError(error)) {
                  return Effect.fail(error);
                }
                return Effect.logInfo(
                  "Agent board falling back from worktree to project root for non-git workspace",
                ).pipe(
                  Effect.annotateLogs({ cardId: card.id, projectId: card.projectId }),
                  Effect.andThen(
                    launchWithStrategy(
                      { type: "root" },
                      CommandId.make(`${commandId}:root-fallback`),
                    ),
                  ),
                );
              }),
            );
            return {
              threadId: launched.threadId,
              runId: extractRunIdFromLaunchResult(launched),
            } as const;
          }),
        );

        const releaseReservation = Effect.all([
          Ref.update(launchingCards, (map) => {
            if (map.get(card.id) !== reservation.token) return map;
            const next = new Map(map);
            next.delete(card.id);
            return next;
          }),
          Ref.update(launchingAgents, (map) => {
            if (map.get(agent.id) !== reservation.token) return map;
            const next = new Map(map);
            next.delete(agent.id);
            return next;
          }),
        ]).pipe(Effect.asVoid);

        let shouldRekickAfterRelease = false;
        yield* Effect.gen(function* () {
          if (Exit.isSuccess(launchExit)) {
            const { threadId, runId } = launchExit.value;
            const committed = yield* lock.withPermits(1)(
              sql.withTransaction(
                Effect.gen(function* () {
                  const state = yield* loadState();
                  const current = findCard(state, card.id);
                  const currentAgent =
                    current?.agentId == null ? undefined : findAgent(state, current.agentId);
                  if (
                    current === undefined ||
                    current.status !== "today" ||
                    current.agentId !== agent.id ||
                    currentAgent === undefined ||
                    currentAgent.retired ||
                    currentAgent.paused
                  ) {
                    return false;
                  }
                  const running = yield* patchCard(current, { status: "doing", waitingOn: null });
                  const withThread: BoardCard = {
                    ...running,
                    threadId,
                    startedAt,
                  };
                  yield* writeCard(withThread);
                  yield* persistActiveRunId(card.id, runId);
                  return true;
                }),
              ),
            );
            if (!committed) {
              // Card was retired/archived/paused while provisioning was in flight; stop the orphan thread.
              yield* interruptCardThread({
                cardId: card.id,
                projectId: card.projectId,
                threadId,
                runId,
                reason: "Board card was cancelled while launching.",
              });
              return;
            }
            yield* watchRun(card.id, card.projectId, threadId, runId);
            yield* notifyChanged;
            return;
          }

          if (Cause.hasInterruptsOnly(launchExit.cause)) {
            return;
          }
          yield* lock.withPermits(1)(
            sql.withTransaction(
              Effect.gen(function* () {
                const state = yield* loadState();
                const current = findCard(state, card.id);
                if (current === undefined || current.status !== "today") return;
                yield* patchCard(current, {
                  status: "waiting",
                  waitingOn: {
                    type: "you",
                    reason: "failed",
                    message: "The card couldn't start. Check the agent's provider, then try again.",
                  },
                  blockedCount: current.blockedCount + 1,
                });
              }),
            ),
          );
          yield* Effect.logWarning("Agent board card could not start").pipe(
            Effect.annotateLogs({ cardId: card.id, cause: String(launchExit.cause) }),
          );
          yield* notifyChanged;
          shouldRekickAfterRelease = true;
        }).pipe(Effect.ensuring(releaseReservation));
        // Kick AFTER releasing `launchingCards`/`launchingAgents` so the next ready
        // card for this agent is immediately eligible instead of being stranded.
        if (shouldRekickAfterRelease) {
          yield* kickDispatch;
        }
      });

      const releaseBatchReservations = (reservations: ReadonlyArray<LaunchReservation>) =>
        reservations.length === 0
          ? Effect.void
          : Effect.all([
              Ref.update(launchingCards, (map) => {
                let next: Map<BoardCardId, symbol> | null = null;
                for (const r of reservations) {
                  if ((next ?? map).get(r.card.id) === r.token) {
                    next ??= new Map(map);
                    next.delete(r.card.id);
                  }
                }
                return next ?? map;
              }),
              Ref.update(launchingAgents, (map) => {
                let next: Map<AgentId, symbol> | null = null;
                for (const r of reservations) {
                  if ((next ?? map).get(r.agent.id) === r.token) {
                    next ??= new Map(map);
                    next.delete(r.agent.id);
                  }
                }
                return next ?? map;
              }),
            ]).pipe(Effect.asVoid);

      const dispatchPass = Effect.fn("AgentBoardService.dispatchPass")(function* () {
        const phase1 = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const committed = yield* sql.withTransaction(
              Effect.gen(function* () {
                const state = yield* loadState();
                const inFlightCards = yield* Ref.get(launchingCards);
                const inFlightAgents = yield* Ref.get(launchingAgents);
                // Present in-flight reservations to `planDispatch` as busy so neither
                // the same card nor the same agent is double-dispatched concurrently.
                const effectiveState: BoardState =
                  inFlightCards.size === 0 && inFlightAgents.size === 0
                    ? state
                    : {
                        ...state,
                        cards: state.cards.map((card) =>
                          inFlightCards.has(card.id) ? { ...card, status: "doing" as const } : card,
                        ),
                        agents: state.agents.map((agent) =>
                          inFlightAgents.has(agent.id) ? { ...agent, paused: true } : agent,
                        ),
                      };
                const plan = planDispatch(effectiveState);
                if (
                  plan.pickups.length === 0 &&
                  plan.start.length === 0 &&
                  plan.awaitStart.length === 0
                ) {
                  return { changedImmediately: false, reservations: [] as LaunchReservation[] };
                }
                for (const pickup of plan.pickups) {
                  const card = findCard(state, pickup.cardId);
                  if (card !== undefined) {
                    yield* writeCard({
                      ...card,
                      agentId: pickup.agentId,
                      updatedAt: yield* nowIso,
                    });
                  }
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
                const reservations: LaunchReservation[] = [];
                for (const card of plan.start) {
                  const agentId = card.agentId;
                  if (agentId === null) continue;
                  const agent = findAgent(state, agentId);
                  if (agent === undefined) continue;
                  const mode = effectivePermissionMode(card, agent, state.projectSettings);
                  const finishedChildren = state.cards
                    .filter((c) => c.parentCardId === card.id && c.status === "done")
                    .map((c) => ({
                      card: c,
                      agentName:
                        c.agentId === null
                          ? "Agent"
                          : (findAgent(state, c.agentId)?.name ?? "Agent"),
                    }));
                  const text = cardPrompt({ agent, card, finishedChildren });
                  const runKey = `${card.id}:${card.sentBackCount}:${card.blockedCount}:${card.updatedAt}`;
                  const commandId = CommandId.make(`agent-board:${runKey}`);
                  const messageId = MessageId.make(`agent-board-message:${runKey}`);
                  const startedAt = yield* nowIso;
                  reservations.push({
                    token: Symbol(`launch:${card.id}`),
                    card,
                    agent,
                    mode,
                    text,
                    commandId,
                    messageId,
                    startedAt,
                    existingThreadId: card.threadId,
                  });
                }
                return {
                  changedImmediately: plan.pickups.length > 0 || plan.awaitStart.length > 0,
                  reservations,
                };
              }),
            );
            // Populate in-memory reservations ONLY AFTER SQLite commit succeeds (while still
            // under `lock`) so a rolled-back transaction can never leak a reservation.
            if (committed.reservations.length > 0) {
              yield* Ref.update(launchingCards, (map) => {
                const next = new Map(map);
                for (const r of committed.reservations) next.set(r.card.id, r.token);
                return next;
              });
              yield* Ref.update(launchingAgents, (map) => {
                const next = new Map(map);
                for (const r of committed.reservations) next.set(r.agent.id, r.token);
                return next;
              });
            }
            return committed;
          }),
        );
        // Fork each reservation into `serviceScope` under `launchPermits` so one slow
        // worktree launch never blocks Phase-1 planning for other agents created later.
        // Any unforked reservations are released on error/interruption so none can leak.
        const remaining = new Set(phase1.reservations);
        yield* Effect.gen(function* () {
          if (phase1.changedImmediately) {
            yield* notifyChanged;
          }
          for (const reservation of phase1.reservations) {
            const forkedLaunch = launchPermits
              .withPermits(1)(launchReservedCard(reservation))
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.void
                    : Effect.logWarning("Agent board card launch failed").pipe(
                        Effect.annotateLogs({
                          cardId: reservation.card.id,
                          cause: String(cause),
                        }),
                      ),
                ),
                Effect.ensuring(releaseBatchReservations([reservation])),
              );
            yield* Effect.forkIn(forkedLaunch, serviceScope);
            remaining.delete(reservation);
          }
        }).pipe(Effect.ensuring(Effect.suspend(() => releaseBatchReservations([...remaining]))));
      });

      // Coalesce bursts of mutations into one sequential background dispatch loop instead of
      // forking unbounded concurrent fibers.
      const kickDispatch: Effect.Effect<void> = Effect.gen(function* () {
        const shouldStartLoop = yield* Ref.modify(dispatchLoopState, (current) =>
          current.running
            ? ([false, { running: true, dirty: true }] as const)
            : ([true, { running: true, dirty: false }] as const),
        );
        if (!shouldStartLoop) return;
        const runLoop = Effect.gen(function* () {
          while (true) {
            yield* dispatchPass().pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("Agent board dispatch pass failed").pipe(
                      Effect.annotateLogs({ cause: String(cause) }),
                    ),
              ),
            );
            const keepGoing = yield* Ref.modify(dispatchLoopState, (current) =>
              current.dirty
                ? ([true, { running: true, dirty: false }] as const)
                : ([false, { running: false, dirty: false }] as const),
            );
            if (!keepGoing) return;
          }
        }).pipe(Effect.ensuring(Ref.set(dispatchLoopState, { running: false, dirty: false })));
        yield* Effect.forkIn(runLoop, serviceScope);
      });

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
        mutate(
          "retire the agent",
          (initialState) =>
            Effect.gen(function* () {
              const agent = yield* requireAgent(initialState, input.id);
              yield* writeAgent({
                ...agent,
                retired: true,
                paused: true,
                updatedAt: yield* nowIso,
              });
              const cancellations: PendingThreadCancellation[] = [];
              const cancelledIds = new Set<BoardCardId>();
              const cancelRunningTree = (root: BoardCard) =>
                Effect.gen(function* () {
                  const fresh = yield* loadState();
                  const descendants = collectDescendantCardsDepthFirst(root.id, fresh.cards);
                  for (const descendant of descendants) {
                    if (cancelledIds.has(descendant.id)) continue;
                    if (descendant.status === "done" || descendant.status === "archived") continue;
                    cancelledIds.add(descendant.id);
                    if (descendant.status === "doing") {
                      cancellations.push({
                        cardId: descendant.id,
                        projectId: descendant.projectId,
                        threadId: descendant.threadId,
                        reason: `Cancelled because agent ${agent.name} was retired.`,
                      });
                      const cancelledDescendant = yield* patchCard(
                        descendant.agentId === agent.id
                          ? { ...descendant, agentId: null }
                          : descendant,
                        {
                          status: "waiting",
                          waitingOn: {
                            type: "you",
                            reason: "failed",
                            message: `Cancelled because ${agent.name} was retired.`,
                          },
                          lastRunStatus: "cancelled",
                        },
                      );
                      yield* deleteActiveRunId(descendant.id);
                      // Reload fresh board state so wakeParent sees every previously cancelled sibling.
                      yield* wakeParent(yield* loadState(), cancelledDescendant);
                    } else if (
                      descendant.status === "today" ||
                      (descendant.status === "waiting" && descendant.waitingOn?.type === "card")
                    ) {
                      const note = `[Cancelled because parent agent ${agent.name} was retired.]`;
                      const archivedDescendant = yield* patchCard(
                        descendant.agentId === agent.id
                          ? { ...descendant, agentId: null }
                          : descendant,
                        {
                          status: "archived",
                          waitingOn: null,
                          notes:
                            descendant.notes.trim().length > 0
                              ? `${descendant.notes}\n\n${note}`
                              : note,
                        },
                      );
                      yield* deleteActiveRunId(descendant.id);
                      yield* wakeParent(yield* loadState(), archivedDescendant);
                    } else if (descendant.agentId === agent.id) {
                      yield* patchCard(
                        { ...descendant, agentId: null },
                        { status: "today", waitingOn: null },
                      );
                    }
                  }
                });

              for (const card of initialState.cards) {
                if (card.agentId !== agent.id) continue;
                const freshState = yield* loadState();
                const current = findCard(freshState, card.id);
                if (current === undefined) continue;
                if (current.status === "doing") {
                  yield* cancelRunningTree(current);
                  if (!cancelledIds.has(current.id)) {
                    cancelledIds.add(current.id);
                    cancellations.push({
                      cardId: current.id,
                      projectId: current.projectId,
                      threadId: current.threadId,
                      reason: `Cancelled because agent ${agent.name} was retired.`,
                    });
                    const cancelled = yield* patchCard(
                      { ...current, agentId: null },
                      {
                        status: "waiting",
                        waitingOn: {
                          type: "you",
                          reason: "failed",
                          message: `Cancelled because ${agent.name} was retired.`,
                        },
                        lastRunStatus: "cancelled",
                      },
                    );
                    yield* deleteActiveRunId(current.id);
                    // Reload fresh state after patching so multiple cancelled siblings under
                    // one waiting parent accurately settle and wake the parent with all summaries.
                    yield* wakeParent(yield* loadState(), cancelled);
                  }
                } else if (current.status === "today") {
                  if (!cancelledIds.has(current.id)) {
                    yield* patchCard(
                      { ...current, agentId: null },
                      { status: "today", waitingOn: null },
                    );
                  }
                } else if (current.status === "waiting") {
                  if (current.waitingOn?.type === "card") {
                    yield* cancelRunningTree(current);
                    const afterTree = findCard(yield* loadState(), current.id) ?? current;
                    yield* patchCard(
                      { ...afterTree, agentId: null },
                      { status: "today", waitingOn: null },
                    );
                  } else {
                    yield* patchCard(
                      { ...current, agentId: null },
                      { status: "today", waitingOn: null },
                    );
                  }
                }
              }
              return cancellations;
            }),
          cancelCardsDepthFirst,
        );

      // Off-lock, off-transaction chat launch: checks existing chat under short lock,
      // performs slow thread shell lookup & launch outside lock/SQLite transaction,
      // then commits atomically (interrupting any raced/orphaned thread).
      const openAgentChat: AgentBoardService["Service"]["openAgentChat"] = (input) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const chatKey = `${input.id}:${input.projectId}`;
            const candidateGate = yield* Deferred.make<void>();
            const gateChoice = yield* Ref.modify(
              openingChats,
              (
                map,
              ): readonly [
                { readonly leader: boolean; readonly gate: Deferred.Deferred<void> },
                ReadonlyMap<string, Deferred.Deferred<void>>,
              ] => {
                const existing = map.get(chatKey);
                if (existing !== undefined) {
                  return [{ leader: false, gate: existing }, map];
                }
                const next = new Map(map);
                next.set(chatKey, candidateGate);
                return [{ leader: true, gate: candidateGate }, next];
              },
            );
            if (!gateChoice.leader) {
              yield* restore(Deferred.await(gateChoice.gate));
              return { snapshot: yield* restore(snapshot()) };
            }
            return yield* restore(
              Effect.gen(function* () {
                const preCheck = yield* lock.withPermits(1)(
                  Effect.gen(function* () {
                    const state = yield* loadState();
                    const agent = yield* requireAgent(state, input.id);
                    if (agent.retired)
                      return yield* Effect.fail(boardError(`${agent.name} is retired.`));
                    if (!agent.projectIds.includes(input.projectId)) {
                      return yield* Effect.fail(boardError(`${agent.name} isn't on this project.`));
                    }
                    const existing = (agent.chats ?? []).find(
                      (chat) => chat.projectId === input.projectId,
                    );
                    const runtimeMode =
                      state.projectSettings.find((setting) => setting.projectId === input.projectId)
                        ?.permissionMode ?? agent.defaultPermissionMode;
                    return { agent, existing, runtimeMode } as const;
                  }),
                );

                if (preCheck.existing !== undefined) {
                  // A chat the owner deleted is started again; any other chat is reused as it is.
                  const shell = yield* threadManagement.getThreadShell(preCheck.existing.threadId);
                  if (shell !== null) {
                    return { snapshot: yield* snapshot() };
                  }
                }

                const now = yield* nowIso;
                const key = `${preCheck.agent.id}:${input.projectId}:${now}`;
                const launched = yield* threadLaunch.launch({
                  commandId: CommandId.make(`agent-board-chat:${key}`),
                  projectId: input.projectId,
                  title: `${preCheck.agent.name} · Chat`,
                  modelSelection: preCheck.agent.modelSelection,
                  runtimeMode: preCheck.runtimeMode,
                  interactionMode: "default",
                  workspaceStrategy: { type: "root" },
                  initialMessage: {
                    messageId: MessageId.make(`agent-board-chat-message:${key}`),
                    text: chatPrompt({ agent: preCheck.agent }),
                    attachments: [],
                  },
                  createdBy: "system",
                  creationSource: "server",
                });

                const committed = yield* lock.withPermits(1)(
                  sql.withTransaction(
                    Effect.gen(function* () {
                      const fresh = yield* loadState();
                      const currentAgent = findAgent(fresh, input.id);
                      if (
                        currentAgent === undefined ||
                        currentAgent.retired ||
                        !currentAgent.projectIds.includes(input.projectId)
                      ) {
                        return false;
                      }
                      const currentChats = currentAgent.chats ?? [];
                      const currentExisting = currentChats.find(
                        (chat) => chat.projectId === input.projectId,
                      );
                      if (
                        currentExisting !== undefined &&
                        currentExisting.threadId !== preCheck.existing?.threadId
                      ) {
                        return false;
                      }
                      yield* writeAgent({
                        ...currentAgent,
                        chats: [
                          ...currentChats.filter((chat) => chat.projectId !== input.projectId),
                          { projectId: input.projectId, threadId: launched.threadId },
                        ],
                        updatedAt: now,
                      });
                      return true;
                    }),
                  ),
                );

                if (!committed) {
                  yield* threadManagement
                    .interruptThread({
                      projectId: input.projectId,
                      commandId: CommandId.make(`agent-board-chat-orphan:${launched.threadId}`),
                      threadId: launched.threadId,
                      reason: "Agent was retired or another chat won the race.",
                    })
                    .pipe(Effect.catchCause(() => Effect.void));
                } else {
                  yield* notifyChanged;
                  yield* kickDispatch;
                }
                return { snapshot: yield* snapshot() };
              }),
            ).pipe(
              Effect.ensuring(
                Ref.update(openingChats, (map) => {
                  if (map.get(chatKey) !== gateChoice.gate) return map;
                  const next = new Map(map);
                  next.delete(chatKey);
                  return next;
                }).pipe(
                  Effect.andThen(Deferred.succeed(gateChoice.gate, undefined).pipe(Effect.asVoid)),
                ),
              ),
            );
          }),
        ).pipe(
          Effect.mapError((cause) =>
            isAgentBoardError(cause) ? cause : boardError("Could not open the chat.", cause),
          ),
          Effect.withSpan("AgentBoardService.open_the_chat"),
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
            const dayAgo = DateTime.formatIso(DateTime.subtract(now, { hours: 24 }));
            const recentRows = yield* sql<{ readonly data_json: string }>`
              SELECT data_json FROM agent_board_cards
              WHERE created_at >= ${dayAgo}
            `;
            let dailyFiledCount = 0;
            for (const row of recentRows) {
              const decoded = yield* decodeCard(row.data_json);
              if (decoded.reportToThreadId === input.threadId) {
                dailyFiledCount += 1;
              }
            }
            const check = validateAssignFromChat({
              chatAgent: chat.agent,
              chatThreadId: input.threadId,
              projectId: chat.projectId,
              forAgentName: input.forAgentName,
              state,
              dayAgo,
              dailyFiledCount,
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
        mutate(
          "move the card",
          (state) =>
            Effect.gen(function* () {
              const card = yield* requireCard(state, input.id);
              if (card.status === "doing" && input.status !== "archived") {
                return yield* Effect.fail(
                  boardError("This card is running. Stop its thread first."),
                );
              }
              const cancellations: PendingThreadCancellation[] = [];
              if (input.status === "archived") {
                const descendants = collectDescendantCardsDepthFirst(card.id, state.cards);
                for (const descendant of descendants) {
                  if (descendant.status === "done" || descendant.status === "archived") continue;
                  if (descendant.status === "doing") {
                    cancellations.push({
                      cardId: descendant.id,
                      projectId: descendant.projectId,
                      threadId: descendant.threadId,
                      reason: `Cancelled because parent card "${card.title}" was archived.`,
                    });
                  }
                  yield* patchCard(descendant, {
                    status: "archived",
                    waitingOn: null,
                    ...(descendant.status === "doing"
                      ? { lastRunStatus: "cancelled" as const }
                      : {}),
                  });
                  yield* deleteActiveRunId(descendant.id);
                }
                if (card.status === "doing") {
                  cancellations.push({
                    cardId: card.id,
                    projectId: card.projectId,
                    threadId: card.threadId,
                    reason: `Cancelled because card "${card.title}" was archived.`,
                  });
                }
              }
              const now = yield* nowIso;
              const moved = yield* patchCard(card, {
                status: input.status,
                waitingOn: null,
                completedAt: input.status === "done" ? now : card.completedAt,
                ...(input.status === "archived" && card.status === "doing"
                  ? { lastRunStatus: "cancelled" as const }
                  : {}),
              });
              if (input.status === "archived") {
                yield* deleteActiveRunId(card.id);
              }
              if (moved.status === "done" || moved.status === "archived") {
                yield* wakeParent(yield* loadState(), moved);
              }
              return cancellations;
            }),
          cancelCardsDepthFirst,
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
              if (card.status !== "waiting" || card.waitingOn?.type !== "you") {
                return yield* Effect.fail(
                  boardError("Only a card waiting on you can be accepted."),
                );
              }
              const done = yield* patchCard(card, {
                status: "done",
                waitingOn: null,
                completedAt: yield* nowIso,
              });
              yield* deleteActiveRunId(card.id);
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
            const projectMode =
              state.projectSettings.find((setting) => setting.projectId === fromCard.projectId)
                ?.permissionMode ?? null;
            const parentEffective: AgentPermissionMode =
              fromAgent !== undefined
                ? effectivePermissionMode(fromCard, fromAgent, state.projectSettings)
                : (fromCard.permissionMode ?? projectMode ?? "approval-required");
            const targetCeiling =
              projectMode !== null
                ? minPermissionMode(projectMode, check.value.defaultPermissionMode)
                : check.value.defaultPermissionMode;
            const childPermissionMode = minPermissionMode(parentEffective, targetCeiling);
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

      // Wait for startup recovery (`ServerActivation`) before reattaching watchers or
      // dispatching new cards, so boot-time recovery cannot cancel newly launched runs.
      yield* forkParked(
        Effect.gen(function* () {
          const recovered = yield* lock.withPermits(1)(
            sql.withTransaction(
              Effect.gen(function* () {
                const state = yield* loadState();
                const persistedRunIds = yield* loadActiveRunIds();
                const activeCards: Array<{
                  readonly card: BoardCard;
                  readonly runId: RunId | null;
                }> = [];
                let resetWedged = 0;
                for (const card of state.cards) {
                  if (card.status !== "doing") continue;
                  if (card.threadId === null) {
                    // A crash between reservation and thread creation must never wedge the agent slot.
                    yield* patchCard(card, { status: "today", waitingOn: null });
                    yield* deleteActiveRunId(card.id);
                    resetWedged += 1;
                  } else {
                    activeCards.push({
                      card,
                      runId: persistedRunIds.get(card.id) ?? null,
                    });
                  }
                }
                return { activeCards, resetWedged };
              }),
            ),
          );
          for (const { card, runId } of recovered.activeCards) {
            yield* watchRun(card.id, card.projectId, card.threadId, runId);
          }
          if (recovered.resetWedged > 0) {
            yield* notifyChanged;
          }
          yield* kickDispatch;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Agent board startup failed").pipe(
              Effect.annotateLogs({ cause: String(cause) }),
            ),
          ),
        ),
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

export const layer = layerWithOptions();
