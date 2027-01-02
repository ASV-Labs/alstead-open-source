import {
  CommandId,
  CompareModelsError,
  CompareRound,
  CompareSessionState,
  CompareTarget,
  CompareTurnResponse,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  type CompareGetSessionInput,
  type CompareSelectWinnerInput,
  type CompareSendFollowUpInput,
  type CompareStartInput,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as InferenceRequests from "../persistence/InferenceRequests.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

const TargetsJson = Schema.fromJsonString(Schema.Array(CompareTarget));
const decodeTargetsJson = Schema.decodeUnknownEffect(TargetsJson);
const encodeTargetsJson = Schema.encodeEffect(TargetsJson);

const RoundsJson = Schema.fromJsonString(Schema.Array(CompareRound));
const decodeRoundsJson = Schema.decodeUnknownEffect(RoundsJson);
const encodeRoundsJson = Schema.encodeEffect(RoundsJson);

const CompareSessionRow = Schema.Struct({
  compare_id: Schema.String,
  project_id: ProjectId,
  targets_json: Schema.String,
  rounds_json: Schema.String,
  winner_target_key: Schema.NullOr(Schema.String),
  collapsed_thread_id: Schema.NullOr(ThreadId),
  created_at: IsoDateTime,
  updated_at: IsoDateTime,
});
const decodeCompareRows = Schema.decodeUnknownEffect(Schema.Array(CompareSessionRow));

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const DEFAULT_WATCH_TIMEOUT_MS = 10 * 60_000;

export function makeCompareTargetKey(target: CompareTarget, duplicateIndex?: number): string {
  const base = `${target.instanceId}::${target.model}`;
  return duplicateIndex === undefined || duplicateIndex === 0
    ? base
    : `${base}#${duplicateIndex + 1}`;
}

function buildTargetKeys(targets: ReadonlyArray<CompareTarget>): ReadonlyArray<string> {
  const seenCounts = new Map<string, number>();
  return targets.map((target) => {
    const base = makeCompareTargetKey(target);
    const count = seenCounts.get(base) ?? 0;
    seenCounts.set(base, count + 1);
    return makeCompareTargetKey(target, count);
  });
}

const isCompareModelsError = Schema.is(CompareModelsError);

const toCompareError =
  (code: string, fallback: string) =>
  (cause: unknown): CompareModelsError =>
    isCompareModelsError(cause)
      ? cause
      : new CompareModelsError({
          code,
          message: cause instanceof Error ? `${fallback}: ${cause.message}` : fallback,
        });

function latestAssistantContent(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  userMessageId?: MessageId,
): { readonly content: string; readonly run: OrchestrationV2Run | undefined } {
  const matchedRun =
    userMessageId === undefined
      ? projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]
      : projection.runs.find((candidate) => candidate.userMessageId === userMessageId);

  const assistantMessages = projection.messages.filter((msg) => {
    if (msg.role !== "assistant") return false;
    if (matchedRun !== undefined && msg.runId !== null) {
      return msg.runId === matchedRun.id;
    }
    return true;
  });
  const lastAssistant = assistantMessages.at(-1);
  return {
    content: lastAssistant?.text ?? "",
    run: matchedRun,
  };
}

function computeRunLatencyMs(run: OrchestrationV2Run | undefined): number | undefined {
  if (run === undefined || run.startedAt === null || run.completedAt === null) {
    return undefined;
  }
  return Math.max(
    0,
    DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt),
  );
}

export class CompareSessionService extends Context.Service<
  CompareSessionService,
  {
    readonly start: (
      input: CompareStartInput,
    ) => Effect.Effect<CompareSessionState, CompareModelsError>;
    readonly sendFollowUp: (
      input: CompareSendFollowUpInput,
    ) => Effect.Effect<CompareSessionState, CompareModelsError>;
    readonly selectWinner: (
      input: CompareSelectWinnerInput,
    ) => Effect.Effect<CompareSessionState, CompareModelsError>;
    readonly getSession: (
      input: CompareGetSessionInput,
    ) => Effect.Effect<CompareSessionState, CompareModelsError>;
  }
>()("@alstead/server/swarm/CompareSessionService") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const inferenceLogOpt = yield* Effect.serviceOption(InferenceRequests.InferenceRequestLog);
  const serviceScope = yield* Effect.scope;

  const dbLock = yield* Semaphore.make(1);
  const localProjectLocks = yield* Ref.make<ReadonlyMap<ProjectId, Semaphore.Semaphore>>(new Map());
  const sessionModes = yield* Ref.make<ReadonlyMap<string, { readonly isolatedWorktree: boolean }>>(
    new Map(),
  );
  const activeBackgroundFibers = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<Fiber.Fiber<void, never>>>
  >(new Map());

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const getLocalProjectLock = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const existing = (yield* Ref.get(localProjectLocks)).get(projectId);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(localProjectLocks, (map) => {
        const current = map.get(projectId);
        if (current !== undefined) return [current, map] as const;
        const next = new Map(map);
        next.set(projectId, created);
        return [created, next] as const;
      });
    });

  const isLocalProviderInstance = (instanceId: ProviderInstanceId): Effect.Effect<boolean> =>
    providerInstances.getInstance(instanceId).pipe(
      Effect.flatMap((instance) =>
        instance === undefined
          ? Effect.succeed(false)
          : instance.snapshot.getSnapshot.pipe(
              Effect.map(
                (snapshot) =>
                  snapshot.inference === "local" || snapshot.inferenceServerId !== undefined,
              ),
              Effect.orElseSucceed(() => false),
            ),
      ),
    );

  const registerBackgroundFiber = (compareId: string, fiber: Fiber.Fiber<void, never>) =>
    Ref.update(activeBackgroundFibers, (map) => {
      const next = new Map(map);
      next.set(compareId, [...(next.get(compareId) ?? []), fiber]);
      return next;
    });

  const interruptCompareFibers = (compareId: string) =>
    Ref.modify(activeBackgroundFibers, (map) => {
      const fibers = map.get(compareId) ?? [];
      if (fibers.length === 0) return [fibers, map] as const;
      const next = new Map(map);
      next.delete(compareId);
      return [fibers, next] as const;
    }).pipe(
      Effect.flatMap((fibers) =>
        Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

  const loadRow = (compareId: string) =>
    sql`
      SELECT compare_id, project_id, targets_json, rounds_json, winner_target_key,
             collapsed_thread_id, created_at, updated_at
      FROM compare_sessions
      WHERE compare_id = ${compareId}
      LIMIT 1
    `.pipe(
      Effect.flatMap(decodeCompareRows),
      Effect.mapError(toCompareError("persistence_error", "Failed to load compare session")),
      Effect.flatMap((rows) => {
        const row = rows[0];
        if (row === undefined) {
          return Effect.fail(
            new CompareModelsError({
              code: "not_found",
              message: `Compare session "${compareId}" was not found.`,
            }),
          );
        }
        return Effect.all([
          decodeTargetsJson(row.targets_json),
          decodeRoundsJson(row.rounds_json),
        ]).pipe(
          Effect.mapError(toCompareError("decode_error", "Failed to decode compare session")),
          Effect.map(([targets, rounds]) => ({
            state: {
              compareId: row.compare_id,
              projectId: row.project_id,
              targets,
              rounds,
              winnerTargetKey: row.winner_target_key,
              collapsedThreadId: row.collapsed_thread_id,
            } satisfies CompareSessionState,
            createdAt: row.created_at,
          })),
        );
      }),
    );

  const persistRoundPatch = (input: {
    readonly compareId: string;
    readonly roundId: string;
    readonly targetKey: string;
    readonly patch: Partial<CompareTurnResponse>;
  }) =>
    dbLock.withPermits(1)(
      Effect.gen(function* () {
        const { state } = yield* loadRow(input.compareId);
        let changed = false;
        const nextRounds = state.rounds.map((round) => {
          if (round.roundId !== input.roundId) return round;
          return {
            ...round,
            responses: round.responses.map((response) => {
              if (response.targetKey !== input.targetKey) return response;
              changed = true;
              return { ...response, ...input.patch };
            }),
          };
        });
        if (!changed) return;
        const roundsJson = yield* encodeRoundsJson(nextRounds).pipe(
          Effect.mapError(toCompareError("encode_error", "Failed to encode compare rounds")),
        );
        const now = yield* nowIso;
        yield* sql`
          UPDATE compare_sessions
          SET rounds_json = ${roundsJson}, updated_at = ${now}
          WHERE compare_id = ${input.compareId}
        `.pipe(
          Effect.mapError(toCompareError("persistence_error", "Failed to update compare session")),
        );
      }),
    );

  const readTargetMetrics = Effect.fn("CompareSessionService.readTargetMetrics")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly target: CompareTarget;
    readonly userMessageId?: MessageId;
  }) {
    const projection = yield* threadManagement
      .getProjectThreadRecords({ projectId: input.projectId, threadId: input.threadId }, [
        "runs",
        "messages",
        "turnItems",
      ])
      .pipe(Effect.option);
    if (Option.isNone(projection)) {
      return null;
    }
    const { content, run } = latestAssistantContent(projection.value, input.userMessageId);
    const failureItem = (projection.value.turnItems ?? []).findLast(
      (item) => item.type === "error" && (run === undefined || item.runId === run.id),
    );
    const failureDetail = failureItem?.type === "error" ? failureItem.failure.message.trim() : "";
    const local = yield* isLocalProviderInstance(input.target.instanceId);
    const inferenceStats = Option.isSome(inferenceLogOpt)
      ? yield* inferenceLogOpt.value
          .latestForThread(input.threadId)
          .pipe(Effect.orElseSucceed(() => null))
      : null;

    const latencyMs =
      computeRunLatencyMs(run) ??
      (inferenceStats !== null &&
      inferenceStats.ttftMs !== null &&
      inferenceStats.queueWaitMs !== null
        ? Math.max(0, Math.round(inferenceStats.ttftMs + inferenceStats.queueWaitMs))
        : undefined);
    const tokensPerSecond =
      inferenceStats?.decodeTokensPerSecond != null
        ? Number(inferenceStats.decodeTokensPerSecond.toFixed(1))
        : undefined;

    let status: CompareTurnResponse["status"] = "streaming";
    let error: string | undefined;
    if (run !== undefined && TERMINAL_RUN_STATUSES.has(run.status)) {
      if (run.status === "completed") {
        status = "completed";
      } else {
        status = "error";
        error = failureDetail || `Run ended with status "${run.status}".`;
      }
    }

    return {
      status,
      content,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
      ...(local && status === "completed" ? { costUsd: 0 } : {}),
      ...(error !== undefined ? { error } : {}),
    } satisfies Partial<CompareTurnResponse>;
  });

  const watchTargetRun = (input: {
    readonly compareId: string;
    readonly roundId: string;
    readonly projectId: ProjectId;
    readonly targetKey: string;
    readonly target: CompareTarget;
    readonly threadId: ThreadId;
    readonly userMessageId?: MessageId;
  }) =>
    Effect.gen(function* () {
      const waited = yield* threadManagement
        .waitForThread({
          projectId: input.projectId,
          threadId: input.threadId,
          timeoutMs: DEFAULT_WATCH_TIMEOUT_MS,
        })
        .pipe(Effect.exit);

      if (waited._tag === "Failure") {
        if (Cause.hasInterruptsOnly(waited.cause)) return;
        yield* persistRoundPatch({
          compareId: input.compareId,
          roundId: input.roundId,
          targetKey: input.targetKey,
          patch: {
            status: "error",
            error: "Target execution failed.",
          },
        }).pipe(Effect.ignore);
        return;
      }

      const metrics = yield* readTargetMetrics({
        projectId: input.projectId,
        threadId: input.threadId,
        target: input.target,
        ...(input.userMessageId !== undefined ? { userMessageId: input.userMessageId } : {}),
      });
      if (waited.value.timedOut) {
        yield* persistRoundPatch({
          compareId: input.compareId,
          roundId: input.roundId,
          targetKey: input.targetKey,
          patch: {
            ...(metrics ?? {}),
            status: "error",
            error: "Model response timed out.",
          },
        }).pipe(Effect.ignore);
      } else if (metrics !== null) {
        const settledPatch =
          metrics.status === "streaming"
            ? {
                ...metrics,
                status:
                  (metrics.content ?? "").trim().length > 0
                    ? ("completed" as const)
                    : ("error" as const),
                ...((metrics.content ?? "").trim().length === 0
                  ? {
                      error: metrics.error ?? "Model finished without producing a response.",
                    }
                  : {}),
              }
            : metrics;
        yield* persistRoundPatch({
          compareId: input.compareId,
          roundId: input.roundId,
          targetKey: input.targetKey,
          patch: settledPatch,
        }).pipe(Effect.ignore);
      } else {
        yield* persistRoundPatch({
          compareId: input.compareId,
          roundId: input.roundId,
          targetKey: input.targetKey,
          patch: {
            status: "error",
            error: "Model run ended without readable metrics.",
          },
        }).pipe(Effect.ignore);
      }
    }).pipe(Effect.ignore);

  const start: CompareSessionService["Service"]["start"] = Effect.fn("CompareSessionService.start")(
    function* (input) {
      if (input.targets.length < 2 || input.targets.length > 4) {
        return yield* new CompareModelsError({
          code: "invalid_target_count",
          message: `Compare mode requires between 2 and 4 models (received ${input.targets.length}).`,
        });
      }

      const projectOpt = yield* projects
        .getById(input.projectId)
        .pipe(
          Effect.mapError(toCompareError("project_lookup_failed", "Failed to look up project")),
        );
      if (Option.isNone(projectOpt)) {
        return yield* new CompareModelsError({
          code: "project_not_found",
          message: `Project "${input.projectId}" was not found.`,
        });
      }
      const project = projectOpt.value;
      const isGitRepo = yield* git
        .isRepository(project.workspaceRoot)
        .pipe(Effect.orElseSucceed(() => false));
      const requestedEnvMode = input.envMode ?? "worktree";
      const isolatedWorktree = isGitRepo && requestedEnvMode === "worktree";

      const compareId = `compare-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
      const roundId = `round-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
      const targetKeys = buildTargetKeys(input.targets);
      const runtimeMode = input.runtimeMode ?? "approval-required";
      const interactionMode = input.interactionMode ?? "default";

      yield* Ref.update(sessionModes, (map) => {
        const next = new Map(map);
        next.set(compareId, { isolatedWorktree });
        return next;
      });

      const targetEntries = input.targets.map((target, index) => ({
        target,
        targetKey: targetKeys[index]!,
        index,
      }));

      const launchedTargets = yield* Effect.forEach(
        targetEntries,
        ({ target, targetKey }) =>
          Effect.gen(function* () {
            const cmdId = CommandId.make(
              `compare:${compareId}:${roundId}:${targetKey}:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`,
            );
            const msgId = MessageId.make(
              `compare-msg:${compareId}:${roundId}:${targetKey}:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`,
            );
            const displayLabel = target.displayName ?? target.model;
            const launched = yield* threadLaunch
              .launch({
                commandId: cmdId,
                projectId: input.projectId,
                title: `Compare · ${displayLabel}`,
                modelSelection: {
                  instanceId: target.instanceId,
                  model: target.model,
                },
                runtimeMode,
                interactionMode,
                workspaceStrategy: isolatedWorktree
                  ? { type: "worktree", baseRef: "HEAD", startFromOrigin: false }
                  : { type: "root" },
                ...(isolatedWorktree
                  ? {
                      initialMessage: {
                        messageId: msgId,
                        text: input.prompt,
                        attachments: [],
                      },
                    }
                  : {}),
                createdBy: "user",
                creationSource: "server",
              })
              .pipe(
                Effect.mapError(
                  toCompareError(
                    "launch_failed",
                    `Failed to launch compare target ${displayLabel}`,
                  ),
                ),
              );
            return {
              target,
              targetKey,
              threadId: launched.threadId,
              messageId: msgId,
            };
          }),
        // Serialize thread/worktree creation to avoid concurrent `.git/config.lock` races;
        // each launched thread executes its model turn concurrently once started.
        { concurrency: 1 },
      );

      const now = yield* nowIso;
      const initialResponses: CompareTurnResponse[] = launchedTargets.map(
        ({ target, targetKey, threadId }) => ({
          targetKey,
          target,
          threadId,
          status: "streaming",
          content: "",
        }),
      );
      const initialRound: CompareRound = {
        roundId,
        prompt: input.prompt,
        createdAt: now,
        responses: initialResponses,
      };
      const state: CompareSessionState = {
        compareId,
        projectId: input.projectId,
        targets: input.targets,
        rounds: [initialRound],
        winnerTargetKey: null,
        collapsedThreadId: null,
      };

      const [targetsJson, roundsJson] = yield* Effect.all([
        encodeTargetsJson(state.targets),
        encodeRoundsJson(state.rounds),
      ]).pipe(Effect.mapError(toCompareError("encode_error", "Failed to encode compare session")));

      yield* sql`
      INSERT INTO compare_sessions (
        compare_id, project_id, targets_json, rounds_json, winner_target_key,
        collapsed_thread_id, created_at, updated_at
      )
      VALUES (
        ${compareId},
        ${input.projectId},
        ${targetsJson},
        ${roundsJson},
        NULL,
        NULL,
        ${now},
        ${now}
      )
    `.pipe(Effect.mapError(toCompareError("persistence_error", "Failed to save compare session")));

      if (isolatedWorktree) {
        // All targets run in parallel in isolated git worktrees.
        for (const entry of launchedTargets) {
          const fiber = yield* watchTargetRun({
            compareId,
            roundId,
            projectId: input.projectId,
            targetKey: entry.targetKey,
            target: entry.target,
            threadId: entry.threadId,
            userMessageId: entry.messageId,
          }).pipe(Effect.forkIn(serviceScope));
          yield* registerBackgroundFiber(compareId, fiber);
        }
      } else {
        // Local mode: serialize target turns under a per-project lock to prevent concurrent
        // working-tree file-write races.
        const projectLock = yield* getLocalProjectLock(input.projectId);
        const sequentialFiber = yield* Effect.forEach(
          launchedTargets,
          (entry) =>
            projectLock.withPermits(1)(
              Effect.gen(function* () {
                const sendRes = yield* threadManagement
                  .sendToThread({
                    projectId: input.projectId,
                    commandId: CommandId.make(
                      `compare-local:${compareId}:${roundId}:${entry.targetKey}`,
                    ),
                    threadId: entry.threadId,
                    messageId: entry.messageId,
                    text: input.prompt,
                    attachments: [],
                    modelSelection: {
                      instanceId: entry.target.instanceId,
                      model: entry.target.model,
                    },
                    mode: "auto",
                    createdBy: "user",
                    creationSource: "server",
                  })
                  .pipe(Effect.exit);
                if (sendRes._tag === "Failure") {
                  if (Cause.hasInterruptsOnly(sendRes.cause)) return;
                  yield* persistRoundPatch({
                    compareId,
                    roundId,
                    targetKey: entry.targetKey,
                    patch: {
                      status: "error",
                      error: "Failed to dispatch compare prompt.",
                    },
                  }).pipe(Effect.ignore);
                  return;
                }
                yield* watchTargetRun({
                  compareId,
                  roundId,
                  projectId: input.projectId,
                  targetKey: entry.targetKey,
                  target: entry.target,
                  threadId: entry.threadId,
                  userMessageId: entry.messageId,
                });
              }),
            ),
          { concurrency: 1, discard: true },
        ).pipe(Effect.ignore, Effect.forkIn(serviceScope));
        yield* registerBackgroundFiber(compareId, sequentialFiber);
      }

      return state;
    },
  );

  const sendFollowUp: CompareSessionService["Service"]["sendFollowUp"] = Effect.fn(
    "CompareSessionService.sendFollowUp",
  )(function* (input) {
    const { state } = yield* loadRow(input.compareId);
    if (state.collapsedThreadId !== null || state.winnerTargetKey !== null) {
      return yield* new CompareModelsError({
        code: "session_collapsed",
        message: "Cannot send compare follow-up after a winner has already been selected.",
      });
    }
    const latestRound = state.rounds.at(-1);
    if (latestRound === undefined) {
      return yield* new CompareModelsError({
        code: "empty_session",
        message: "Compare session has no active target threads.",
      });
    }

    const roundId = `round-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
    const now = yield* nowIso;
    const modeInfo = (yield* Ref.get(sessionModes)).get(input.compareId);
    const isolatedWorktree = modeInfo?.isolatedWorktree ?? false;

    const roundTargets = latestRound.responses.map((response) => ({
      targetKey: response.targetKey,
      target: response.target,
      threadId: response.threadId,
      messageId: MessageId.make(
        `compare-followup:${input.compareId}:${roundId}:${response.targetKey}`,
      ),
      commandId: CommandId.make(
        `compare-followup-cmd:${input.compareId}:${roundId}:${response.targetKey}`,
      ),
    }));

    const newRound: CompareRound = {
      roundId,
      prompt: input.prompt,
      createdAt: now,
      responses: roundTargets.map((entry) => ({
        targetKey: entry.targetKey,
        target: entry.target,
        threadId: entry.threadId,
        status: "streaming",
        content: "",
      })),
    };

    const nextState = yield* dbLock.withPermits(1)(
      Effect.gen(function* () {
        const fresh = yield* loadRow(input.compareId);
        if (fresh.state.collapsedThreadId !== null || fresh.state.winnerTargetKey !== null) {
          return yield* new CompareModelsError({
            code: "session_collapsed",
            message: "Cannot send compare follow-up after a winner has already been selected.",
          });
        }
        const updatedRounds = [...fresh.state.rounds, newRound];
        const roundsJson = yield* encodeRoundsJson(updatedRounds).pipe(
          Effect.mapError(toCompareError("encode_error", "Failed to encode compare rounds")),
        );
        yield* sql`
          UPDATE compare_sessions
          SET rounds_json = ${roundsJson}, updated_at = ${now}
          WHERE compare_id = ${input.compareId}
        `.pipe(Effect.mapError(toCompareError("persistence_error", "Failed to persist follow-up")));
        return {
          ...fresh.state,
          rounds: updatedRounds,
        } satisfies CompareSessionState;
      }),
    );

    if (isolatedWorktree) {
      yield* Effect.forEach(
        roundTargets,
        (entry) =>
          Effect.gen(function* () {
            const sendExit = yield* threadManagement
              .sendToThread({
                projectId: nextState.projectId,
                commandId: entry.commandId,
                threadId: entry.threadId,
                messageId: entry.messageId,
                text: input.prompt,
                attachments: [],
                modelSelection: {
                  instanceId: entry.target.instanceId,
                  model: entry.target.model,
                },
                mode: "auto",
                createdBy: "user",
                creationSource: "server",
              })
              .pipe(Effect.exit);
            if (sendExit._tag === "Failure") {
              yield* persistRoundPatch({
                compareId: input.compareId,
                roundId,
                targetKey: entry.targetKey,
                patch: { status: "error", error: "Failed to broadcast follow-up." },
              }).pipe(Effect.ignore);
              return;
            }
            const fiber = yield* watchTargetRun({
              compareId: input.compareId,
              roundId,
              projectId: nextState.projectId,
              targetKey: entry.targetKey,
              target: entry.target,
              threadId: entry.threadId,
              userMessageId: entry.messageId,
            }).pipe(Effect.forkIn(serviceScope));
            yield* registerBackgroundFiber(input.compareId, fiber);
          }),
        { concurrency: "unbounded", discard: true },
      );
    } else {
      const projectLock = yield* getLocalProjectLock(nextState.projectId);
      const sequentialFiber = yield* Effect.forEach(
        roundTargets,
        (entry) =>
          projectLock.withPermits(1)(
            Effect.gen(function* () {
              const sendExit = yield* threadManagement
                .sendToThread({
                  projectId: nextState.projectId,
                  commandId: entry.commandId,
                  threadId: entry.threadId,
                  messageId: entry.messageId,
                  text: input.prompt,
                  attachments: [],
                  modelSelection: {
                    instanceId: entry.target.instanceId,
                    model: entry.target.model,
                  },
                  mode: "auto",
                  createdBy: "user",
                  creationSource: "server",
                })
                .pipe(Effect.exit);
              if (sendExit._tag === "Failure") {
                if (Cause.hasInterruptsOnly(sendExit.cause)) return;
                yield* persistRoundPatch({
                  compareId: input.compareId,
                  roundId,
                  targetKey: entry.targetKey,
                  patch: { status: "error", error: "Failed to broadcast follow-up." },
                }).pipe(Effect.ignore);
                return;
              }
              yield* watchTargetRun({
                compareId: input.compareId,
                roundId,
                projectId: nextState.projectId,
                targetKey: entry.targetKey,
                target: entry.target,
                threadId: entry.threadId,
                userMessageId: entry.messageId,
              });
            }),
          ),
        { concurrency: 1, discard: true },
      ).pipe(Effect.ignore, Effect.forkIn(serviceScope));
      yield* registerBackgroundFiber(input.compareId, sequentialFiber);
    }

    return nextState;
  });

  const selectWinner: CompareSessionService["Service"]["selectWinner"] = Effect.fn(
    "CompareSessionService.selectWinner",
  )(function* (input) {
    const { state } = yield* loadRow(input.compareId);
    const latestRound = state.rounds.at(-1);
    const winnerResponse = latestRound?.responses.find((r) => r.targetKey === input.targetKey);
    if (winnerResponse === undefined) {
      return yield* new CompareModelsError({
        code: "target_not_found",
        message: `Target "${input.targetKey}" was not found in compare session "${input.compareId}".`,
      });
    }

    if (state.winnerTargetKey !== null && state.winnerTargetKey !== input.targetKey) {
      return yield* new CompareModelsError({
        code: "winner_already_selected",
        message: `Compare session "${input.compareId}" already selected winner "${state.winnerTargetKey}".`,
      });
    }

    // Stop background watchers first so non-winning runs don't race archival.
    yield* interruptCompareFibers(input.compareId);

    const projectOpt = yield* projects
      .getById(state.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const projectRoot = Option.isSome(projectOpt) ? projectOpt.value.workspaceRoot : null;

    const nonWinners = (latestRound?.responses ?? []).filter(
      (r) => r.targetKey !== input.targetKey,
    );

    // Archive non-winning threads and remove clean temporary worktrees (preserving dirty ones).
    yield* Effect.forEach(
      nonWinners,
      (loser) =>
        Effect.gen(function* () {
          yield* threadManagement
            .interruptThread({
              projectId: state.projectId,
              commandId: CommandId.make(`compare-interrupt:${input.compareId}:${loser.threadId}`),
              threadId: loser.threadId,
              reason: "Compare winner selected.",
            })
            .pipe(Effect.ignore);

          const threadRecords = yield* threadManagement
            .getThreadRecords(loser.threadId, [])
            .pipe(Effect.option);
          const worktreePath = Option.isSome(threadRecords)
            ? threadRecords.value.thread.worktreePath
            : null;

          yield* threadManagement
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`compare-archive:${input.compareId}:${loser.threadId}`),
              threadId: loser.threadId,
            })
            .pipe(Effect.ignore);

          if (worktreePath !== null && projectRoot !== null && worktreePath !== projectRoot) {
            const status = yield* git.localStatus({ cwd: worktreePath }).pipe(Effect.option);
            const isDirty = Option.isSome(status) && status.value.hasWorkingTreeChanges;
            if (!isDirty) {
              yield* git
                .removeWorktree({
                  cwd: projectRoot,
                  path: worktreePath,
                  force: false,
                })
                .pipe(Effect.ignore);
            }
          }
        }),
      { concurrency: "unbounded", discard: true },
    );

    const now = yield* nowIso;
    yield* dbLock.withPermits(1)(
      sql`
        UPDATE compare_sessions
        SET winner_target_key = ${input.targetKey},
            collapsed_thread_id = ${winnerResponse.threadId},
            updated_at = ${now}
        WHERE compare_id = ${input.compareId}
      `.pipe(
        Effect.mapError(
          toCompareError("persistence_error", "Failed to record compare session winner"),
        ),
      ),
    );

    return {
      ...state,
      winnerTargetKey: input.targetKey,
      collapsedThreadId: winnerResponse.threadId,
    } satisfies CompareSessionState;
  });

  const getSession: CompareSessionService["Service"]["getSession"] = Effect.fn(
    "CompareSessionService.getSession",
  )(function* (input) {
    const { state } = yield* loadRow(input.compareId);
    const hasStreaming = state.rounds.some((round) =>
      round.responses.some((response) => response.status === "streaming"),
    );
    if (!hasStreaming) return state;

    let changed = false;
    const syncedRounds = yield* Effect.forEach(state.rounds, (round) =>
      Effect.forEach(round.responses, (response) =>
        Effect.gen(function* () {
          if (response.status !== "streaming") return response;
          const metrics = yield* readTargetMetrics({
            projectId: state.projectId,
            threadId: response.threadId,
            target: response.target,
          });
          if (metrics === null) return response;
          if (
            metrics.status !== response.status ||
            metrics.content !== response.content ||
            metrics.latencyMs !== response.latencyMs ||
            metrics.tokensPerSecond !== response.tokensPerSecond ||
            metrics.costUsd !== response.costUsd
          ) {
            changed = true;
            return { ...response, ...metrics };
          }
          return response;
        }),
      ).pipe(Effect.map((responses) => ({ ...round, responses }))),
    );

    if (changed) {
      const roundsJson = yield* encodeRoundsJson(syncedRounds).pipe(
        Effect.mapError(toCompareError("encode_error", "Failed to encode compare rounds")),
      );
      const now = yield* nowIso;
      yield* dbLock.withPermits(1)(
        sql`
          UPDATE compare_sessions
          SET rounds_json = ${roundsJson}, updated_at = ${now}
          WHERE compare_id = ${input.compareId}
        `.pipe(
          Effect.mapError(toCompareError("persistence_error", "Failed to update compare session")),
        ),
      );
    }

    return {
      ...state,
      rounds: syncedRounds,
    } satisfies CompareSessionState;
  });

  return CompareSessionService.of({
    start,
    sendFollowUp,
    selectWinner,
    getSession,
  });
});

export const layer = Layer.effect(CompareSessionService, make);
