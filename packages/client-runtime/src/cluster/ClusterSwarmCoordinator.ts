import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  SWARM_WS_METHODS,
  SwarmError,
  type SwarmAgentOutput,
  type SwarmAgentSlot,
  type SwarmContextPolicy,
  type SwarmPattern,
  type SwarmRunInput,
  type SwarmRunRecord,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";

export interface ClusterSwarmSlotRequest {
  readonly runId: string;
  readonly phase: "draft" | "review" | "synthesize";
  readonly slot: SwarmAgentSlot;
  readonly prompt: string;
  readonly contextPolicy: SwarmContextPolicy;
  readonly projectId: ProjectId | undefined;
  readonly approvedConsentId?: string;
  readonly includeMemoryIds: ReadonlyArray<string>;
}

export interface ClusterSwarmSlotResult {
  readonly text: string;
  readonly latencyMs?: number;
}

export type ClusterSwarmSlotExecutor = (
  request: ClusterSwarmSlotRequest,
) => Effect.Effect<ClusterSwarmSlotResult, SwarmError>;

export type ClusterSingleNodeDispatcher = (
  environmentId: EnvironmentId,
  input: SwarmRunInput,
) => Effect.Effect<SwarmRunRecord, SwarmError>;

export type ClusterSingleNodeCanceller = (
  environmentId: EnvironmentId,
  runId: string,
) => Effect.Effect<SwarmRunRecord, SwarmError>;

export type ClusterSingleNodePoller = (
  environmentId: EnvironmentId,
  runId: string,
) => Effect.Effect<SwarmRunRecord, SwarmError>;

export interface ClusterSwarmCoordinatorOptions {
  readonly slotExecutor?: ClusterSwarmSlotExecutor;
  readonly singleNodeDispatcher?: ClusterSingleNodeDispatcher;
  readonly singleNodeCanceller?: ClusterSingleNodeCanceller;
  readonly singleNodePoller?: ClusterSingleNodePoller;
  readonly singleNodePollIntervalMs?: number;
}

export interface ClusterSwarmRunInput {
  readonly prompt: string;
  readonly pattern: SwarmPattern;
  readonly contextPolicy: SwarmContextPolicy;
  readonly agents: ReadonlyArray<SwarmAgentSlot>;
  readonly primaryEnvironmentId: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly projectIdByEnvironment?: ReadonlyMap<EnvironmentId, ProjectId>;
  readonly approvedConsentId?: string;
  readonly includeMemoryIds?: ReadonlyArray<string>;
  readonly onProgress?: (record: SwarmRunRecord) => void;
}

const isSwarmError = Schema.is(SwarmError);

const toSwarmError =
  (code: string, fallback: string) =>
  (cause: unknown): SwarmError =>
    isSwarmError(cause)
      ? cause
      : new SwarmError({
          code,
          message: cause instanceof Error ? `${fallback}: ${cause.message}` : fallback,
        });

export function groupSlotsByEnvironment(
  slots: ReadonlyArray<SwarmAgentSlot>,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SwarmAgentSlot>> {
  const grouped = new Map<EnvironmentId, SwarmAgentSlot[]>();
  for (const slot of slots) {
    const existing = grouped.get(slot.environmentId);
    if (existing === undefined) {
      grouped.set(slot.environmentId, [slot]);
    } else {
      existing.push(slot);
    }
  }
  return grouped;
}

function validateAgentCount(pattern: SwarmPattern, count: number): Effect.Effect<void, SwarmError> {
  if (pattern === "review" && (count < 2 || count > 5)) {
    return Effect.fail(
      new SwarmError({
        code: "invalid_agent_count",
        message: `Review swarms require between 2 and 5 agents (received ${count}).`,
      }),
    );
  }
  if (pattern === "compare" && (count < 2 || count > 10)) {
    return Effect.fail(
      new SwarmError({
        code: "invalid_agent_count",
        message: `Compare swarms require between 2 and 10 agents (received ${count}).`,
      }),
    );
  }
  return Effect.void;
}

function extractDisagreements(reviewText: string): ReadonlyArray<string> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of reviewText.split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(?:[-*]\s*)?DISAGREEMENT:\s*(.+)$/i);
    const item = match?.[1]?.trim();
    if (item && !seen.has(item.toLowerCase())) {
      seen.add(item.toLowerCase());
      out.push(item);
    }
  }
  return out;
}

function buildSlotPrompt(input: {
  readonly slot: SwarmAgentSlot;
  readonly prompt: string;
  readonly contextPolicy: SwarmContextPolicy;
}): string {
  const policyLine =
    input.contextPolicy === "isolated"
      ? "Context Policy: ISOLATED (Prompt-only). Excludes chat history, workspace files, memory, and tools."
      : "Context Policy: TOOL-ENABLED RESEARCH. Read-only research/repo tools permitted within project confinement (approval-required).";
  const roleLine = input.slot.instructions.trim()
    ? `Role Instructions:\n${input.slot.instructions.trim()}`
    : "";
  return [`Role: ${input.slot.roleName}`, policyLine, roleLine, `User Prompt:\n${input.prompt}`]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

function buildCrossReviewPrompt(input: {
  readonly reviewer: SwarmAgentSlot;
  readonly prompt: string;
  readonly drafts: ReadonlyArray<{ readonly slot: SwarmAgentSlot; readonly text: string }>;
}): string {
  const draftSections = input.drafts
    .map(
      (draft, idx) =>
        `--- Draft ${idx + 1}: ${draft.slot.roleName} (${draft.slot.model}) ---\n${draft.text}`,
    )
    .join("\n\n");
  return [
    `You are "${input.reviewer.roleName}" reviewing peer drafts across environments.`,
    `Original Prompt:\n${input.prompt}`,
    `Peer Drafts:\n${draftSections}`,
    `Highlight agreements, gaps, and list every unresolved disagreement prefixed with "DISAGREEMENT: ".`,
  ].join("\n\n");
}

function buildSynthesisPrompt(input: {
  readonly prompt: string;
  readonly drafts: ReadonlyArray<{
    readonly slot: SwarmAgentSlot;
    readonly draftText: string;
    readonly reviewNotes?: string | undefined;
  }>;
  readonly unresolvedDisagreements: ReadonlyArray<string>;
}): string {
  const sections = input.drafts
    .map(
      (d, idx) =>
        `=== Agent ${idx + 1}: ${d.slot.roleName} (${d.slot.environmentId}/${d.slot.model}) ===\n${d.draftText}${d.reviewNotes ? `\nCross-review:\n${d.reviewNotes}` : ""}`,
    )
    .join("\n\n");
  const disagreementSection =
    input.unresolvedDisagreements.length > 0
      ? `\n\nUnresolved Disagreements:\n${input.unresolvedDisagreements.map((d) => `- ${d}`).join("\n")}`
      : "";
  return [
    "Synthesize a clear final answer on the primary node from all multi-environment drafts and cross-reviews.",
    `Original Prompt:\n${input.prompt}`,
    sections,
    disagreementSection,
  ]
    .filter((s) => s.length > 0)
    .join("\n\n");
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export class ClusterSwarmCoordinator extends Context.Service<
  ClusterSwarmCoordinator,
  {
    readonly run: (input: ClusterSwarmRunInput) => Effect.Effect<SwarmRunRecord, SwarmError>;
    readonly cancel: (runId: string) => Effect.Effect<SwarmRunRecord | null, SwarmError>;
  }
>()("@alstead/client-runtime/cluster/ClusterSwarmCoordinator") {}

export const makeWithOptions = (options: ClusterSwarmCoordinatorOptions = {}) =>
  Effect.gen(function* () {
    const registryOpt = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
    const crypto = yield* Crypto.Crypto;
    const envSemaphores = yield* Ref.make<ReadonlyMap<EnvironmentId, Semaphore.Semaphore>>(
      new Map(),
    );
    const activeRuns = yield* Ref.make<
      ReadonlyMap<
        string,
        {
          readonly singleNodeEnvironmentId: EnvironmentId | null;
          readonly cancelRequested: Ref.Ref<boolean>;
          readonly fiber: Ref.Ref<Fiber.Fiber<SwarmRunRecord, SwarmError> | null>;
          readonly lastRecord: Ref.Ref<SwarmRunRecord>;
        }
      >
    >(new Map());

    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    const getEnvironmentSemaphore = (environmentId: EnvironmentId) =>
      Effect.gen(function* () {
        const existing = (yield* Ref.get(envSemaphores)).get(environmentId);
        if (existing !== undefined) return existing;
        const created = yield* Semaphore.make(1);
        return yield* Ref.modify(envSemaphores, (map) => {
          const current = map.get(environmentId);
          if (current !== undefined) return [current, map] as const;
          const next = new Map(map);
          next.set(environmentId, created);
          return [created, next] as const;
        });
      });

    const defaultSingleNodeDispatcher: ClusterSingleNodeDispatcher = (environmentId, input) =>
      Effect.gen(function* () {
        if (registryOpt._tag === "None") {
          return yield* new SwarmError({
            code: "registry_unavailable",
            message: "EnvironmentRegistry is unavailable for swarm dispatch.",
          });
        }
        return yield* registryOpt.value
          .run(environmentId, requestGuarded(SWARM_WS_METHODS.swarmRun, input))
          .pipe(
            Effect.mapError(
              toSwarmError("remote_swarm_failed", `Failed to run swarm on ${environmentId}`),
            ),
          );
      });

    const defaultSingleNodeCanceller: ClusterSingleNodeCanceller = (environmentId, runId) =>
      Effect.gen(function* () {
        if (registryOpt._tag === "None") {
          return yield* new SwarmError({
            code: "registry_unavailable",
            message: "EnvironmentRegistry is unavailable for swarm cancel.",
          });
        }
        return yield* registryOpt.value
          .run(environmentId, requestGuarded(SWARM_WS_METHODS.swarmCancel, { runId }))
          .pipe(
            Effect.mapError(
              toSwarmError("remote_cancel_failed", `Failed to cancel swarm on ${environmentId}`),
            ),
          );
      });

    const defaultSingleNodePoller: ClusterSingleNodePoller = (environmentId, runId) =>
      Effect.gen(function* () {
        if (registryOpt._tag === "None") {
          return yield* new SwarmError({
            code: "registry_unavailable",
            message: "EnvironmentRegistry is unavailable for swarm status polling.",
          });
        }
        return yield* registryOpt.value
          .run(environmentId, requestGuarded(SWARM_WS_METHODS.swarmGetRun, { runId }))
          .pipe(
            Effect.mapError(
              toSwarmError("remote_poll_failed", `Failed to poll swarm run on ${environmentId}`),
            ),
          );
      });

    const defaultSlotExecutor: ClusterSwarmSlotExecutor = (request) =>
      Effect.gen(function* () {
        if (registryOpt._tag === "None") {
          return yield* new SwarmError({
            code: "registry_unavailable",
            message: "EnvironmentRegistry is unavailable for multi-environment swarm slot.",
          });
        }
        if (request.projectId === undefined) {
          return yield* new SwarmError({
            code: "project_required",
            message: `Project ID is required to run slot "${request.slot.roleName}" on environment "${request.slot.environmentId}".`,
          });
        }
        const registry = registryOpt.value;
        const startedMs = yield* Clock.currentTimeMillis;
        const uuid = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
        const cmdId = CommandId.make(
          `cluster-swarm:${request.runId}:${request.slot.slotId}:${uuid}`,
        );
        const msgId = MessageId.make(
          `cluster-swarm-msg:${request.runId}:${request.slot.slotId}:${uuid}`,
        );

        const launched = yield* registry
          .run(
            request.slot.environmentId,
            requestGuarded("orchestration.launchThread", {
              commandId: cmdId,
              projectId: request.projectId,
              title: `Swarm · ${request.slot.roleName}`,
              modelSelection: {
                instanceId: request.slot.instanceId,
                model: request.slot.model,
              },
              runtimeMode: "approval-required",
              interactionMode: "plan",
              workspaceStrategy: { type: "root" },
              ...(request.contextPolicy === "tools_research" &&
              request.approvedConsentId !== undefined
                ? { approvedConsentId: request.approvedConsentId }
                : {}),
              includeMemoryIds:
                request.contextPolicy === "isolated" ? [] : request.includeMemoryIds,
              initialMessage: {
                messageId: msgId,
                text: request.prompt,
                attachments: [],
              },
            }),
          )
          .pipe(
            Effect.mapError(
              toSwarmError(
                "slot_launch_failed",
                `Failed to launch slot "${request.slot.roleName}" on ${request.slot.environmentId}`,
              ),
            ),
          );

        const threadId = launched.threadId;
        const result = yield* Effect.gen(function* () {
          // Poll projection until terminal run status or timeout.
          const deadlineMs = (yield* Clock.currentTimeMillis) + 10 * 60_000;
          while ((yield* Clock.currentTimeMillis) < deadlineMs) {
            const projection = yield* registry
              .run(
                request.slot.environmentId,
                requestGuarded("orchestration.getThreadProjection", { threadId }),
              )
              .pipe(
                Effect.mapError(
                  toSwarmError("slot_poll_failed", "Failed to read slot thread projection"),
                ),
              );
            const latestRun = [...projection.runs].sort((a, b) => b.ordinal - a.ordinal)[0];
            if (latestRun !== undefined && TERMINAL_RUN_STATUSES.has(latestRun.status)) {
              if (latestRun.status !== "completed") {
                return yield* new SwarmError({
                  code: "slot_failed",
                  message: `Slot "${request.slot.roleName}" ended with status "${latestRun.status}".`,
                });
              }
              const assistantMsg = projection.messages.findLast((m) => m.role === "assistant");
              const text = assistantMsg?.text ?? "";
              if (text.trim().length === 0) {
                return yield* new SwarmError({
                  code: "empty_draft",
                  message: `Slot "${request.slot.roleName}" returned an empty response.`,
                });
              }
              const finishedMs = yield* Clock.currentTimeMillis;
              return {
                text,
                latencyMs: Math.max(0, finishedMs - startedMs),
              } satisfies ClusterSwarmSlotResult;
            }
            yield* Effect.sleep(Duration.millis(250));
          }
          return yield* new SwarmError({
            code: "slot_timeout",
            message: `Slot "${request.slot.roleName}" timed out.`,
          });
        }).pipe(
          Effect.ensuring(
            registry
              .run(
                request.slot.environmentId,
                requestGuarded("orchestration.dispatchCommand", {
                  type: "thread.archive",
                  commandId: CommandId.make(`cluster-swarm-archive:${request.runId}:${threadId}`),
                  threadId,
                }),
              )
              .pipe(Effect.ignore),
          ),
        );

        return result;
      });

    const slotExecutor = options.slotExecutor ?? defaultSlotExecutor;
    const singleNodeDispatcher = options.singleNodeDispatcher ?? defaultSingleNodeDispatcher;
    const singleNodeCanceller = options.singleNodeCanceller ?? defaultSingleNodeCanceller;
    const singleNodePoller = options.singleNodePoller ?? defaultSingleNodePoller;
    const singleNodePollIntervalMs = options.singleNodePollIntervalMs ?? 150;

    const runSlotSerialized = (request: ClusterSwarmSlotRequest) =>
      Effect.gen(function* () {
        const semaphore = yield* getEnvironmentSemaphore(request.slot.environmentId);
        return yield* semaphore.withPermits(1)(slotExecutor(request));
      });

    const run: ClusterSwarmCoordinator["Service"]["run"] = Effect.fn("ClusterSwarmCoordinator.run")(
      function* (input) {
        yield* validateAgentCount(input.pattern, input.agents.length);

        const grouped = groupSlotsByEnvironment(input.agents);
        const distinctEnvironments = [...grouped.keys()];

        // Fast path: all slots live on a single EnvironmentId -> delegate directly to server SwarmService.
        if (distinctEnvironments.length === 1) {
          const targetEnv = distinctEnvironments[0]!;
          const resolvedProjectId = input.projectIdByEnvironment?.get(targetEnv) ?? input.projectId;
          const singleInput: SwarmRunInput = {
            prompt: input.prompt,
            pattern: input.pattern,
            contextPolicy: input.contextPolicy,
            agents: input.agents,
            ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
            ...(input.approvedConsentId !== undefined
              ? { approvedConsentId: input.approvedConsentId }
              : {}),
            ...(input.contextPolicy === "tools_research" && input.includeMemoryIds !== undefined
              ? { includeMemoryIds: input.includeMemoryIds }
              : {}),
          };
          const initial = yield* singleNodeDispatcher(targetEnv, singleInput);
          input.onProgress?.(initial);
          if (TERMINAL_RUN_STATUSES.has(initial.status)) {
            return initial;
          }

          const cancelRequested = yield* Ref.make(false);
          const recordRef = yield* Ref.make(initial);
          const fiberRef = yield* Ref.make<Fiber.Fiber<SwarmRunRecord, SwarmError> | null>(null);
          yield* Ref.update(activeRuns, (map) => {
            const next = new Map(map);
            next.set(initial.runId, {
              singleNodeEnvironmentId: targetEnv,
              cancelRequested,
              fiber: fiberRef,
              lastRecord: recordRef,
            });
            return next;
          });

          return yield* Effect.gen(function* () {
            let current = initial;
            const deadlineMs = (yield* Clock.currentTimeMillis) + 15 * 60_000;
            while (!TERMINAL_RUN_STATUSES.has(current.status)) {
              if (yield* Ref.get(cancelRequested)) {
                return yield* Ref.get(recordRef);
              }
              if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
                return yield* new SwarmError({
                  code: "swarm_timeout",
                  message: `Swarm run "${initial.runId}" timed out.`,
                });
              }
              if (singleNodePollIntervalMs > 0) {
                yield* Effect.sleep(Duration.millis(singleNodePollIntervalMs));
              } else {
                yield* Effect.yieldNow;
              }
              current = yield* singleNodePoller(targetEnv, initial.runId);
              yield* Ref.set(recordRef, current);
              input.onProgress?.(current);
            }
            return current;
          }).pipe(
            Effect.ensuring(
              Ref.update(activeRuns, (map) => {
                const next = new Map(map);
                next.delete(initial.runId);
                return next;
              }),
            ),
          );
        }

        // Multi-environment cluster orchestration:
        // Different EnvironmentIds execute concurrently; same EnvironmentId serializes via semaphore.
        const runId = `cluster-swarm-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
        const startedAt = yield* nowIso;
        const effectiveMemoryIds: ReadonlyArray<string> =
          input.contextPolicy === "isolated" ? [] : (input.includeMemoryIds ?? []);

        const initialOutputs: SwarmAgentOutput[] = input.agents.map((slot) => ({
          slotId: slot.slotId,
          roleName: slot.roleName,
          environmentId: slot.environmentId,
          model: slot.model,
          status: "queued",
          draftText: "",
        }));

        const initialRecord: SwarmRunRecord = {
          runId,
          prompt: input.prompt,
          pattern: input.pattern,
          contextPolicy: input.contextPolicy,
          status: "running",
          startedAt,
          completedAt: null,
          agentOutputs: initialOutputs,
          synthesizedAnswer: null,
          unresolvedDisagreements: [],
        };

        const cancelRequested = yield* Ref.make(false);
        const fiberRef = yield* Ref.make<Fiber.Fiber<SwarmRunRecord, SwarmError> | null>(null);
        const recordRef = yield* Ref.make(initialRecord);

        yield* Ref.update(activeRuns, (map) => {
          const next = new Map(map);
          next.set(runId, {
            singleNodeEnvironmentId: null,
            cancelRequested,
            fiber: fiberRef,
            lastRecord: recordRef,
          });
          return next;
        });

        const updateRecord = (updater: (prev: SwarmRunRecord) => SwarmRunRecord) =>
          Ref.updateAndGet(recordRef, updater).pipe(
            Effect.tap((next) => Effect.sync(() => input.onProgress?.(next))),
          );

        const updateSlot = (
          slotId: string,
          updater: (prev: SwarmAgentOutput) => SwarmAgentOutput,
        ) =>
          updateRecord((prev) => ({
            ...prev,
            agentOutputs: prev.agentOutputs.map((out) =>
              out.slotId === slotId ? updater(out) : out,
            ),
          }));

        const projectFor = (envId: EnvironmentId): ProjectId | undefined =>
          input.projectIdByEnvironment?.get(envId) ?? input.projectId;

        input.onProgress?.(initialRecord);

        const runEffect = Effect.gen(function* () {
          // Phase 1: Parallel across distinct environments, serialized within each environment.
          const draftResults = yield* Effect.forEach(
            input.agents,
            (slot) =>
              Effect.gen(function* () {
                if (yield* Ref.get(cancelRequested)) {
                  return { slot, ok: false as const };
                }
                yield* updateSlot(slot.slotId, (prev) => ({ ...prev, status: "running" }));
                const startedMs = yield* Clock.currentTimeMillis;
                const prompt = buildSlotPrompt({
                  slot,
                  prompt: input.prompt,
                  contextPolicy: input.contextPolicy,
                });
                const execExit = yield* runSlotSerialized({
                  runId,
                  phase: "draft",
                  slot,
                  prompt,
                  contextPolicy: input.contextPolicy,
                  projectId: projectFor(slot.environmentId),
                  ...(input.contextPolicy === "tools_research" &&
                  input.approvedConsentId !== undefined
                    ? { approvedConsentId: input.approvedConsentId }
                    : {}),
                  includeMemoryIds: effectiveMemoryIds,
                }).pipe(Effect.exit);

                const finishedMs = yield* Clock.currentTimeMillis;
                const fallbackLatency = Math.max(0, finishedMs - startedMs);

                if (execExit._tag === "Failure") {
                  if (
                    Cause.hasInterruptsOnly(execExit.cause) ||
                    (yield* Ref.get(cancelRequested))
                  ) {
                    yield* updateSlot(slot.slotId, (prev) => ({ ...prev, status: "cancelled" }));
                    return { slot, ok: false as const };
                  }
                  const err = Cause.squash(execExit.cause);
                  const message = err instanceof Error ? err.message : String(err);
                  yield* updateSlot(slot.slotId, (prev) => ({
                    ...prev,
                    status: "failed",
                    error: message,
                    latencyMs: fallbackLatency,
                  }));
                  return { slot, ok: false as const };
                }

                yield* updateSlot(slot.slotId, (prev) => ({
                  ...prev,
                  status: "completed",
                  draftText: execExit.value.text,
                  latencyMs: execExit.value.latencyMs ?? fallbackLatency,
                }));
                return { slot, ok: true as const, text: execExit.value.text };
              }),
            { concurrency: "unbounded" },
          );

          if (yield* Ref.get(cancelRequested)) {
            const cancelledAt = yield* nowIso;
            return yield* updateRecord((prev) => ({
              ...prev,
              status: "cancelled",
              completedAt: cancelledAt,
              agentOutputs: prev.agentOutputs.map((out) =>
                out.status === "queued" || out.status === "running"
                  ? { ...out, status: "cancelled" }
                  : out,
              ),
            }));
          }

          const completedDrafts = draftResults.filter(
            (r): r is { readonly slot: SwarmAgentSlot; readonly ok: true; readonly text: string } =>
              r.ok,
          );

          if (completedDrafts.length === 0) {
            const failedAt = yield* nowIso;
            return yield* updateRecord((prev) => ({
              ...prev,
              status: "failed",
              completedAt: failedAt,
            }));
          }

          const currentBeforeCompare = yield* Ref.get(recordRef);
          const failedOutputs = currentBeforeCompare.agentOutputs.filter(
            (out) => out.status === "failed" || out.status === "cancelled",
          );
          const failedPartnerNote =
            failedOutputs.length > 0
              ? `Note — ${failedOutputs.length} swarm partner${failedOutputs.length === 1 ? "" : "s"} did not complete: ${failedOutputs
                  .map((out) => `${out.roleName} (${out.model}): ${out.error ?? out.status}`)
                  .join("; ")}.`
              : null;

          if (input.pattern === "compare") {
            const completedAt = yield* nowIso;
            return yield* updateRecord((prev) => ({
              ...prev,
              status: "completed",
              completedAt,
              synthesizedAnswer: failedPartnerNote,
              unresolvedDisagreements: [],
            }));
          }

          // Phase 2: Cross-review across environments
          yield* updateRecord((prev) => ({ ...prev, status: "reviewing" }));
          const allDisagreements: string[] = [];
          const seenDisagreements = new Set<string>();

          yield* Effect.forEach(
            completedDrafts,
            ({ slot }) =>
              Effect.gen(function* () {
                if (yield* Ref.get(cancelRequested)) return;
                const reviewPrompt = buildCrossReviewPrompt({
                  reviewer: slot,
                  prompt: input.prompt,
                  drafts: completedDrafts.map((d) => ({ slot: d.slot, text: d.text })),
                });
                const reviewExit = yield* runSlotSerialized({
                  runId,
                  phase: "review",
                  slot,
                  prompt: reviewPrompt,
                  contextPolicy: input.contextPolicy,
                  projectId: projectFor(slot.environmentId),
                  ...(input.contextPolicy === "tools_research" &&
                  input.approvedConsentId !== undefined
                    ? { approvedConsentId: input.approvedConsentId }
                    : {}),
                  includeMemoryIds: effectiveMemoryIds,
                }).pipe(Effect.exit);

                if (reviewExit._tag === "Success") {
                  const reviewNotes = reviewExit.value.text;
                  const disagreements = extractDisagreements(reviewNotes);
                  for (const item of disagreements) {
                    const key = item.toLowerCase();
                    if (!seenDisagreements.has(key)) {
                      seenDisagreements.add(key);
                      allDisagreements.push(item);
                    }
                  }
                  yield* updateSlot(slot.slotId, (prev) => ({
                    ...prev,
                    reviewNotes,
                    disagreements,
                  }));
                }
              }),
            { concurrency: "unbounded" },
          );

          if (yield* Ref.get(cancelRequested)) {
            const cancelledAt = yield* nowIso;
            return yield* updateRecord((prev) => ({
              ...prev,
              status: "cancelled",
              completedAt: cancelledAt,
            }));
          }

          // Phase 3: Synthesis always runs on the primary node
          yield* updateRecord((prev) => ({
            ...prev,
            status: "synthesizing",
            unresolvedDisagreements: allDisagreements,
          }));

          const primaryBaseSlot =
            completedDrafts.find((d) => d.slot.environmentId === input.primaryEnvironmentId)
              ?.slot ?? completedDrafts[0]!.slot;

          const synthesizerSlot: SwarmAgentSlot = {
            ...primaryBaseSlot,
            environmentId: input.primaryEnvironmentId,
          };

          const currentSnap = yield* Ref.get(recordRef);
          const synthesisPrompt = buildSynthesisPrompt({
            prompt: input.prompt,
            drafts: completedDrafts.map((d) => {
              const output = currentSnap.agentOutputs.find((o) => o.slotId === d.slot.slotId);
              return {
                slot: d.slot,
                draftText: d.text,
                reviewNotes: output?.reviewNotes,
              };
            }),
            unresolvedDisagreements: allDisagreements,
          });

          const synthExit = yield* runSlotSerialized({
            runId,
            phase: "synthesize",
            slot: synthesizerSlot,
            prompt: synthesisPrompt,
            contextPolicy: input.contextPolicy,
            projectId: projectFor(input.primaryEnvironmentId),
            ...(input.contextPolicy === "tools_research" && input.approvedConsentId !== undefined
              ? { approvedConsentId: input.approvedConsentId }
              : {}),
            includeMemoryIds: effectiveMemoryIds,
          }).pipe(Effect.exit);

          const completedAt = yield* nowIso;
          if (synthExit._tag === "Failure") {
            if (Cause.hasInterruptsOnly(synthExit.cause) || (yield* Ref.get(cancelRequested))) {
              return yield* updateRecord((prev) => ({
                ...prev,
                status: "cancelled",
                completedAt,
              }));
            }
            const fallback = [
              completedDrafts.map((d) => `**${d.slot.roleName}:** ${d.text}`).join("\n\n"),
              ...(failedPartnerNote ? [failedPartnerNote] : []),
            ].join("\n\n");
            return yield* updateRecord((prev) => ({
              ...prev,
              status: "completed",
              completedAt,
              synthesizedAnswer: fallback,
              unresolvedDisagreements: allDisagreements,
            }));
          }

          const synthesizedText =
            failedPartnerNote !== null &&
            !synthExit.value.text.toLowerCase().includes("did not complete")
              ? `${synthExit.value.text}\n\n${failedPartnerNote}`
              : synthExit.value.text;
          return yield* updateRecord((prev) => ({
            ...prev,
            status: "completed",
            completedAt,
            synthesizedAnswer: synthesizedText,
            unresolvedDisagreements: allDisagreements,
          }));
        });

        const fiber = yield* Effect.forkChild(runEffect);
        yield* Ref.set(fiberRef, fiber);

        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(
            Ref.update(activeRuns, (map) => {
              const next = new Map(map);
              next.delete(runId);
              return next;
            }),
          ),
        );

        if (exit._tag === "Success") {
          return exit.value;
        }
        if (Cause.hasInterruptsOnly(exit.cause) || (yield* Ref.get(cancelRequested))) {
          const cancelledAt = yield* nowIso;
          return yield* updateRecord((prev) => ({
            ...prev,
            status: "cancelled",
            completedAt: cancelledAt,
            agentOutputs: prev.agentOutputs.map((out) =>
              out.status === "queued" || out.status === "running"
                ? { ...out, status: "cancelled" }
                : out,
            ),
          }));
        }
        return yield* toSwarmError(
          "cluster_swarm_failed",
          "Cluster swarm run failed",
        )(Cause.squash(exit.cause));
      },
    );

    const cancel: ClusterSwarmCoordinator["Service"]["cancel"] = Effect.fn(
      "ClusterSwarmCoordinator.cancel",
    )(function* (runId) {
      const entry = (yield* Ref.get(activeRuns)).get(runId);
      if (entry === undefined) {
        return null;
      }
      if (entry.singleNodeEnvironmentId !== null) {
        const cancelled = yield* singleNodeCanceller(entry.singleNodeEnvironmentId, runId);
        yield* Ref.set(entry.lastRecord, cancelled);
        yield* Ref.set(entry.cancelRequested, true);
        return cancelled;
      }
      yield* Ref.set(entry.cancelRequested, true);
      const fiber = yield* Ref.get(entry.fiber);
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber);
      }
      const cancelledAt = yield* nowIso;
      return yield* Ref.updateAndGet(entry.lastRecord, (prev): SwarmRunRecord => ({
        ...prev,
        status: "cancelled",
        completedAt: cancelledAt,
        agentOutputs: prev.agentOutputs.map((out) =>
          out.status === "queued" || out.status === "running"
            ? { ...out, status: "cancelled" as const }
            : out,
        ),
      }));
    });

    return ClusterSwarmCoordinator.of({ run, cancel });
  });

export const layerWithOptions = (options: ClusterSwarmCoordinatorOptions = {}) =>
  Layer.effect(ClusterSwarmCoordinator, makeWithOptions(options));

export const layer = layerWithOptions();
