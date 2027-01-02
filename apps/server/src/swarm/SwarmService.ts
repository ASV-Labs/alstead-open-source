import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  SwarmError,
  type MemoryOutboundConsentRequest,
  type SavedSwarmPreset,
  type SwarmAgentOutput,
  type SwarmAgentSlot,
  type SwarmContextPolicy,
  type SwarmDeletePresetInput,
  type SwarmDeletePresetResult,
  type SwarmRunIdInput,
  type SwarmRunInput,
  type SwarmRunRecord,
  type SwarmSavePresetInput,
  type ThreadId,
} from "@alstead/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SavedSwarmStore from "./SavedSwarmStore.ts";

export interface SwarmExecutionRequest {
  readonly runId: string;
  readonly phase: "draft" | "review" | "synthesize";
  readonly slot: SwarmAgentSlot;
  readonly prompt: string;
  readonly contextPolicy: SwarmContextPolicy;
  readonly projectId: ProjectId | undefined;
  readonly allowedTools: ReadonlyArray<string>;
  readonly includeHistory: boolean;
  readonly includeWorkspaceFiles: boolean;
  readonly includeMemoryIds: ReadonlyArray<string>;
  readonly runtimeModeCeiling: "approval-required";
}

export interface SwarmExecutionResult {
  readonly text: string;
  readonly latencyMs?: number;
}

export type SwarmAgentExecutor = (
  request: SwarmExecutionRequest,
) => Effect.Effect<SwarmExecutionResult, SwarmError>;

export interface SwarmOutboundConsentCheckInput {
  readonly prompt: string;
  readonly agents: ReadonlyArray<SwarmAgentSlot>;
  readonly contextPolicy: SwarmContextPolicy;
  readonly approvedConsentId?: string | undefined;
  readonly includeMemoryIds?: ReadonlyArray<string> | undefined;
}

export type SwarmOutboundConsentOutcome =
  | { readonly status: "allowed"; readonly memoryContextBlock?: string | undefined }
  | { readonly status: "stripped" }
  | { readonly status: "needs_consent"; readonly request: MemoryOutboundConsentRequest };

export type SwarmOutboundConsentEvaluator = (
  input: SwarmOutboundConsentCheckInput,
) => Effect.Effect<SwarmOutboundConsentOutcome, SwarmError>;

export interface SwarmServiceOptions {
  readonly executor?: SwarmAgentExecutor;
  readonly outboundConsentEvaluator?: SwarmOutboundConsentEvaluator;
}

const READ_ONLY_RESEARCH_TOOLS: ReadonlyArray<string> = [
  "project_read_file",
  "project_search_contents",
  "project_list_entries",
  "web_search",
];

const DEFAULT_AGENT_WAIT_TIMEOUT_MS = 10 * 60_000;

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

export function buildSwarmSlotPrompt(input: {
  readonly slot: SwarmAgentSlot;
  readonly userPrompt: string;
  readonly contextPolicy: SwarmContextPolicy;
  readonly memoryContextBlock?: string | undefined;
}): string {
  const policyLine =
    input.contextPolicy === "isolated"
      ? "Context Policy: ISOLATED (Prompt-only). You have NO access to chat history, workspace files, personal memories, or external tools. Answer strictly from the prompt and your role instructions."
      : "Context Policy: TOOL-ENABLED RESEARCH. You may use read-only repository and research tools within project confinement under approval-required safeguards.";

  const memoryBlock =
    input.contextPolicy === "tools_research" && input.memoryContextBlock
      ? `\n\n${input.memoryContextBlock}`
      : "";

  const roleInstructions = input.slot.instructions.trim()
    ? `\nRole Instructions:\n${input.slot.instructions.trim()}`
    : "";

  return [
    `Role: ${input.slot.roleName}`,
    policyLine,
    roleInstructions,
    memoryBlock,
    `\nUser Prompt:\n${input.userPrompt}`,
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export function buildCrossReviewPrompt(input: {
  readonly reviewer: SwarmAgentSlot;
  readonly userPrompt: string;
  readonly drafts: ReadonlyArray<{ readonly slot: SwarmAgentSlot; readonly text: string }>;
}): string {
  const draftSections = input.drafts
    .map(
      (draft, idx) =>
        `--- Draft ${idx + 1}: ${draft.slot.roleName} (${draft.slot.model}) ---\n${draft.text}`,
    )
    .join("\n\n");

  return [
    `You are "${input.reviewer.roleName}" performing a cross-review of peer drafts.`,
    `Original Prompt:\n${input.userPrompt}`,
    `Peer Drafts:\n${draftSections}`,
    `Review the drafts critically. Note agreements, blind spots, and factual or architectural disagreements.`,
    `For every unresolved disagreement you identify, output a line prefixed with "DISAGREEMENT: " followed by a concise summary.`,
  ].join("\n\n");
}

export function extractDisagreements(reviewText: string): ReadonlyArray<string> {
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

export function buildSynthesisPrompt(input: {
  readonly userPrompt: string;
  readonly drafts: ReadonlyArray<{
    readonly slot: SwarmAgentSlot;
    readonly draftText: string;
    readonly reviewNotes?: string | undefined;
    readonly disagreements?: ReadonlyArray<string> | undefined;
  }>;
  readonly failedSlots?: ReadonlyArray<{
    readonly roleName: string;
    readonly model: string;
    readonly error?: string | undefined;
  }>;
  readonly unresolvedDisagreements: ReadonlyArray<string>;
}): string {
  const body = input.drafts
    .map((entry, idx) => {
      const reviewPart = entry.reviewNotes ? `\nCross-review notes:\n${entry.reviewNotes}` : "";
      return `=== Agent ${idx + 1}: ${entry.slot.roleName} (${entry.slot.model}) ===\nDraft:\n${entry.draftText}${reviewPart}`;
    })
    .join("\n\n");

  const failedBlock =
    input.failedSlots !== undefined && input.failedSlots.length > 0
      ? `\n\nUnavailable / Failed Partners (note explicitly in your summary):\n${input.failedSlots
          .map((f) => `- ${f.roleName} (${f.model}): ${f.error ?? "failed"}`)
          .join("\n")}`
      : "";

  const disagreementsBlock =
    input.unresolvedDisagreements.length > 0
      ? `\n\nFlagged Disagreements:\n${input.unresolvedDisagreements.map((d) => `- ${d}`).join("\n")}`
      : "";

  return [
    "Synthesize a clear, authoritative final answer from the multi-agent drafts and cross-reviews below.",
    `Original Prompt:\n${input.userPrompt}`,
    body,
    failedBlock,
    disagreementsBlock,
    "Reconcile valid points, highlight any remaining trade-offs or unresolved disagreements, note any failed/unavailable partners, and provide a cohesive answer.",
  ]
    .filter((s) => s.length > 0)
    .join("\n\n");
}

function formatFailedPartnersSummary(
  failedOutputs: ReadonlyArray<SwarmAgentOutput>,
): string | null {
  if (failedOutputs.length === 0) return null;
  const details = failedOutputs
    .map((out) => `${out.roleName} (${out.model}): ${out.error ?? out.status}`)
    .join("; ");
  return `Note — ${failedOutputs.length} swarm partner${failedOutputs.length === 1 ? "" : "s"} did not complete: ${details}.`;
}

export class SwarmService extends Context.Service<
  SwarmService,
  {
    readonly run: (input: SwarmRunInput) => Effect.Effect<SwarmRunRecord, SwarmError>;
    readonly cancel: (input: SwarmRunIdInput) => Effect.Effect<SwarmRunRecord, SwarmError>;
    readonly getRun: (input: SwarmRunIdInput) => Effect.Effect<SwarmRunRecord, SwarmError>;
    readonly listSaved: () => Effect.Effect<ReadonlyArray<SavedSwarmPreset>, SwarmError>;
    readonly savePreset: (
      input: SwarmSavePresetInput,
    ) => Effect.Effect<SavedSwarmPreset, SwarmError>;
    readonly deletePreset: (
      input: SwarmDeletePresetInput,
    ) => Effect.Effect<SwarmDeletePresetResult, SwarmError>;
  }
>()("@alstead/server/swarm/SwarmService") {}

export const makeWithOptions = (options: SwarmServiceOptions = {}) =>
  Effect.gen(function* () {
    const store = yield* SavedSwarmStore.SavedSwarmStore;
    const crypto = yield* Crypto.Crypto;
    const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
    const threadManagementOpt = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    const projectsOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
    const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);

    const RETIRED_BUILTIN_MODELS = new Set(["gpt-5.4", "gemini-2.5-pro", "claude-sonnet-4-6"]);

    const resolveLiveSwarmSlots = (
      slots: ReadonlyArray<SwarmAgentSlot>,
      mode: "builtin" | "run",
    ): Effect.Effect<ReadonlyArray<SwarmAgentSlot>> =>
      Effect.gen(function* () {
        const localEnvId = Option.isSome(serverEnvOpt)
          ? yield* serverEnvOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const allProviders = Option.isSome(providerRegistryOpt)
          ? yield* providerRegistryOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []))
          : [];
        const readyProviders = allProviders.filter(
          (provider) =>
            provider.enabled && provider.status === "ready" && provider.models.length > 0,
        );
        return slots.map((slot, idx) => {
          const resolvedEnvId =
            localEnvId !== undefined && slot.environmentId === EnvironmentId.make("local")
              ? localEnvId
              : slot.environmentId;
          // For explicit user runs, never silently retarget a custom/local slot onto a cloud
          // provider — only rewrite retired built-in preset placeholders (`gpt-5.4`,
          // `gemini-2.5-pro`, `claude-sonnet-4-6`) and `environmentId: "local"`.
          if (mode === "run" && !RETIRED_BUILTIN_MODELS.has(slot.model)) {
            return resolvedEnvId === slot.environmentId
              ? slot
              : { ...slot, environmentId: resolvedEnvId };
          }
          if (readyProviders.length === 0) {
            return resolvedEnvId === slot.environmentId
              ? slot
              : { ...slot, environmentId: resolvedEnvId };
          }
          const matchedProvider = readyProviders.find(
            (provider) => provider.instanceId === slot.instanceId,
          );
          if (matchedProvider !== undefined) {
            const matchedModel = matchedProvider.models.find((m) => m.slug === slot.model);
            if (matchedModel !== undefined) {
              return resolvedEnvId === slot.environmentId
                ? slot
                : { ...slot, environmentId: resolvedEnvId };
            }
            return {
              ...slot,
              environmentId: resolvedEnvId,
              model: matchedProvider.models[0]?.slug ?? slot.model,
            };
          }
          const fallbackProvider = readyProviders[idx % readyProviders.length]!;
          return {
            ...slot,
            environmentId: resolvedEnvId,
            instanceId: fallbackProvider.instanceId,
            model: fallbackProvider.models[0]?.slug ?? slot.model,
          };
        });
      });

    const swarmScope = yield* Scope.make("parallel");
    yield* Effect.addFinalizer(() => Scope.close(swarmScope, Exit.void));

    const envSemaphores = yield* Ref.make<ReadonlyMap<EnvironmentId, Semaphore.Semaphore>>(
      new Map(),
    );
    const activeRuns = yield* Ref.make<
      ReadonlyMap<
        string,
        {
          readonly cancelRequested: Ref.Ref<boolean>;
          readonly fiber: Ref.Ref<Fiber.Fiber<void, never> | null>;
          readonly activeThreads: Ref.Ref<
            ReadonlyArray<{ readonly projectId: ProjectId; readonly threadId: ThreadId }>
          >;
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

    const resolveTargetProjectId = (
      requestedProjectId: ProjectId | undefined,
    ): Effect.Effect<ProjectId | undefined, SwarmError> =>
      Effect.gen(function* () {
        if (requestedProjectId !== undefined) return requestedProjectId;
        if (Option.isNone(projectsOpt)) return undefined;
        const snap = yield* projectsOpt.value.snapshot.pipe(
          Effect.mapError(toSwarmError("project_lookup_failed", "Failed to list projects")),
        );
        return snap.projects[0]?.id;
      });

    const defaultExecutor: SwarmAgentExecutor = (request) =>
      Effect.gen(function* () {
        if (Option.isNone(threadLaunchOpt) || Option.isNone(threadManagementOpt)) {
          return yield* new SwarmError({
            code: "execution_unavailable",
            message: "Thread orchestration services are unavailable for swarm execution.",
          });
        }
        const launchService = threadLaunchOpt.value;
        const mgmtService = threadManagementOpt.value;
        const projectId = yield* resolveTargetProjectId(request.projectId);
        if (projectId === undefined) {
          return yield* new SwarmError({
            code: "project_required",
            message: "A project is required to run swarm agents.",
          });
        }

        const startedMs = yield* Clock.currentTimeMillis;
        const cmdId = CommandId.make(
          `swarm:${request.runId}:${request.phase}:${request.slot.slotId}:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`,
        );
        const msgId = MessageId.make(
          `swarm-msg:${request.runId}:${request.phase}:${request.slot.slotId}:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`,
        );

        const launched = yield* launchService
          .launch({
            commandId: cmdId,
            projectId,
            title: `Swarm · ${request.slot.roleName}`,
            modelSelection: {
              instanceId: request.slot.instanceId,
              model: request.slot.model,
            },
            // Always enforce approval-required floor for safety.
            runtimeMode: request.runtimeModeCeiling,
            // Read-only planning floor for both isolated and tools_research modes.
            interactionMode: "plan",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: msgId,
              text: request.prompt,
              attachments: [],
            },
            includeMemoryIds: request.includeMemoryIds,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError(
              toSwarmError(
                "agent_launch_failed",
                `Failed to start swarm agent "${request.slot.roleName}"`,
              ),
            ),
          );

        const runControl = (yield* Ref.get(activeRuns)).get(request.runId);
        if (runControl !== undefined) {
          yield* Ref.update(runControl.activeThreads, (all) => [
            ...all,
            { projectId, threadId: launched.threadId },
          ]);
        }

        const result = yield* Effect.gen(function* () {
          const waited = yield* mgmtService
            .waitForThread({
              projectId,
              threadId: launched.threadId,
              timeoutMs: DEFAULT_AGENT_WAIT_TIMEOUT_MS,
            })
            .pipe(
              Effect.mapError(
                toSwarmError("agent_wait_failed", `Swarm agent "${request.slot.roleName}" failed`),
              ),
            );
          if (waited.timedOut) {
            return yield* new SwarmError({
              code: "agent_timeout",
              message: `Swarm agent "${request.slot.roleName}" timed out.`,
            });
          }
          if (waited.run?.status !== "completed") {
            const failureProjection = yield* mgmtService
              .getProjectThreadRecords({ projectId, threadId: launched.threadId }, ["turnItems"])
              .pipe(Effect.option);
            const failureItem = Option.isSome(failureProjection)
              ? failureProjection.value.turnItems.findLast(
                  (item) =>
                    item.type === "error" && (waited.run === null || item.runId === waited.run.id),
                )
              : undefined;
            const detail = failureItem?.type === "error" ? failureItem.failure.message.trim() : "";
            return yield* new SwarmError({
              code: "agent_failed",
              message: detail
                ? `Swarm agent "${request.slot.roleName}" failed: ${detail}`
                : `Swarm agent "${request.slot.roleName}" ended with status "${waited.run?.status ?? "unknown"}".`,
            });
          }
          const projection = yield* mgmtService
            .getProjectThreadRecords({ projectId, threadId: launched.threadId }, ["messages"])
            .pipe(
              Effect.mapError(
                toSwarmError(
                  "agent_read_failed",
                  `Failed to read output from "${request.slot.roleName}"`,
                ),
              ),
            );
          const assistantMessage = projection.messages.findLast((m) => m.role === "assistant");
          const text = assistantMessage?.text ?? "";
          if (text.trim().length === 0) {
            return yield* new SwarmError({
              code: "empty_draft",
              message: `Swarm agent "${request.slot.roleName}" returned an empty response.`,
            });
          }
          const finishedMs = yield* Clock.currentTimeMillis;
          return {
            text,
            latencyMs: Math.max(0, finishedMs - startedMs),
          } satisfies SwarmExecutionResult;
        }).pipe(
          Effect.ensuring(
            mgmtService
              .dispatch({
                type: "thread.archive",
                commandId: CommandId.make(`swarm-archive:${request.runId}:${launched.threadId}`),
                threadId: launched.threadId,
              })
              .pipe(Effect.ignore),
          ),
        );

        return result;
      });

    const executor = options.executor ?? defaultExecutor;

    const runSlotSerialized = (request: SwarmExecutionRequest, timeout?: "120 seconds") =>
      Effect.gen(function* () {
        const semaphore = yield* getEnvironmentSemaphore(request.slot.environmentId);
        // Apply per-slot timeout AFTER acquiring the semaphore permit so queued local agents
        // never burn their timeout waiting behind an earlier agent on the same machine.
        return yield* semaphore.withPermits(1)(
          timeout !== undefined
            ? executor(request).pipe(Effect.timeoutOption(timeout))
            : executor(request).pipe(Effect.map(Option.some)),
        );
      });

    const run: SwarmService["Service"]["run"] = Effect.fn("SwarmService.run")(function* (rawInput) {
      const normalizedAgents =
        options.executor === undefined
          ? yield* resolveLiveSwarmSlots(rawInput.agents, "run")
          : rawInput.agents;
      const input: SwarmRunInput =
        normalizedAgents === rawInput.agents ? rawInput : { ...rawInput, agents: normalizedAgents };
      yield* SavedSwarmStore.validateSwarmAgentCount(input.pattern, input.agents.length);

      // Context Policy enforcement:
      // - "isolated" strips history, workspace files, personal memories, and MCP tools unconditionally.
      // - "tools_research" permits read-only tools and checks outbound consent gate when provided.
      const explicitMemoryOptOut =
        input.contextPolicy === "isolated" ||
        (input.includeMemoryIds !== undefined && input.includeMemoryIds.length === 0);
      let effectiveMemoryIds: ReadonlyArray<string> = explicitMemoryOptOut
        ? []
        : (input.includeMemoryIds ?? []);
      const allowedTools: ReadonlyArray<string> =
        input.contextPolicy === "isolated" ? [] : READ_ONLY_RESEARCH_TOOLS;
      const includeWorkspaceFiles = input.contextPolicy === "tools_research";

      let memoryContextBlock: string | undefined;
      if (
        !explicitMemoryOptOut &&
        input.contextPolicy === "tools_research" &&
        options.outboundConsentEvaluator
      ) {
        const consentOutcome = yield* options.outboundConsentEvaluator({
          prompt: input.prompt,
          agents: input.agents,
          contextPolicy: input.contextPolicy,
          ...(input.approvedConsentId !== undefined
            ? { approvedConsentId: input.approvedConsentId }
            : {}),
          ...(input.includeMemoryIds !== undefined ? { includeMemoryIds: effectiveMemoryIds } : {}),
        });
        if (consentOutcome.status === "needs_consent") {
          return yield* new SwarmError({
            code: "consent_required",
            message: `Outbound consent (${consentOutcome.request.consentId}) is required before sending personal memories to ${consentOutcome.request.providerLabel}.`,
          });
        }
        if (consentOutcome.status === "stripped") {
          effectiveMemoryIds = [];
        } else if (consentOutcome.status === "allowed") {
          memoryContextBlock = consentOutcome.memoryContextBlock;
        }
      }

      const runId = `swarm-run-${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`;
      const startedAt = yield* nowIso;
      const initialOutputs: SwarmAgentOutput[] = input.agents.map((slot) => ({
        slotId: slot.slotId,
        roleName: slot.roleName,
        environmentId: slot.environmentId,
        model: slot.model,
        status: "queued",
        draftText: "",
      }));

      let currentRecord: SwarmRunRecord = {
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

      yield* store.saveRun({ run: currentRecord, agents: input.agents });

      const cancelRequested = yield* Ref.make(false);
      const fiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
      const activeThreads = yield* Ref.make<
        ReadonlyArray<{ readonly projectId: ProjectId; readonly threadId: ThreadId }>
      >([]);
      const persistSemaphore = yield* Semaphore.make(1);
      yield* Ref.update(activeRuns, (map) => {
        const next = new Map(map);
        next.set(runId, { cancelRequested, fiber: fiberRef, activeThreads });
        return next;
      });

      const persistCurrent = (next: SwarmRunRecord) =>
        persistSemaphore.withPermits(1)(
          Effect.sync(() => {
            currentRecord = next;
          }).pipe(Effect.andThen(store.updateRun(next))),
        );

      const updateSlot = (slotId: string, updater: (prev: SwarmAgentOutput) => SwarmAgentOutput) =>
        persistSemaphore.withPermits(1)(
          Effect.suspend(() => {
            const next: SwarmRunRecord = {
              ...currentRecord,
              agentOutputs: currentRecord.agentOutputs.map((out) =>
                out.slotId === slotId ? updater(out) : out,
              ),
            };
            currentRecord = next;
            return store.updateRun(next);
          }),
        );

      const runEffect = Effect.gen(function* () {
        // Phase 1: Independent parallel drafts (serialized per EnvironmentId via semaphore)
        const draftResults = yield* Effect.forEach(
          input.agents,
          (slot) =>
            Effect.gen(function* () {
              if (yield* Ref.get(cancelRequested)) {
                return { slot, ok: false as const, cancelled: true as const };
              }
              yield* updateSlot(slot.slotId, (prev) => ({ ...prev, status: "running" }));
              const startedMs = yield* Clock.currentTimeMillis;
              const prompt = buildSwarmSlotPrompt({
                slot,
                userPrompt: input.prompt,
                contextPolicy: input.contextPolicy,
                ...(input.contextPolicy === "tools_research" && memoryContextBlock !== undefined
                  ? { memoryContextBlock }
                  : {}),
              });
              const execExit = yield* runSlotSerialized({
                runId,
                phase: "draft",
                slot,
                prompt,
                contextPolicy: input.contextPolicy,
                projectId: input.projectId,
                allowedTools,
                includeHistory: false,
                includeWorkspaceFiles,
                includeMemoryIds: effectiveMemoryIds,
                runtimeModeCeiling: "approval-required",
              }).pipe(Effect.exit);

              const finishedMs = yield* Clock.currentTimeMillis;
              const fallbackLatency = Math.max(0, finishedMs - startedMs);

              if (execExit._tag === "Failure") {
                if (Cause.hasInterruptsOnly(execExit.cause) || (yield* Ref.get(cancelRequested))) {
                  yield* updateSlot(slot.slotId, (prev) => ({ ...prev, status: "cancelled" }));
                  return { slot, ok: false as const, cancelled: true as const };
                }
                const err = Cause.squash(execExit.cause);
                const message = err instanceof Error ? err.message : String(err);
                yield* updateSlot(slot.slotId, (prev) => ({
                  ...prev,
                  status: "failed",
                  error: message,
                  latencyMs: fallbackLatency,
                }));
                return { slot, ok: false as const, cancelled: false as const };
              }

              if (Option.isNone(execExit.value)) {
                yield* updateSlot(slot.slotId, (prev) => ({
                  ...prev,
                  status: "failed",
                  error: `Swarm agent "${slot.roleName}" timed out.`,
                  latencyMs: fallbackLatency,
                }));
                return { slot, ok: false as const, cancelled: false as const };
              }

              const execValue = execExit.value.value;
              const latencyMs = execValue.latencyMs ?? fallbackLatency;
              yield* updateSlot(slot.slotId, (prev) => ({
                ...prev,
                status: "completed",
                draftText: execValue.text,
                latencyMs,
              }));
              return {
                slot,
                ok: true as const,
                text: execValue.text,
              };
            }),
          { concurrency: "unbounded" },
        );

        if (yield* Ref.get(cancelRequested)) {
          const cancelledRecord: SwarmRunRecord = {
            ...currentRecord,
            status: "cancelled",
            completedAt: yield* nowIso,
            agentOutputs: currentRecord.agentOutputs.map((out) =>
              out.status === "queued" || out.status === "running"
                ? { ...out, status: "cancelled" }
                : out,
            ),
          };
          yield* persistCurrent(cancelledRecord);
          return cancelledRecord;
        }

        const completedDrafts = draftResults.filter(
          (r): r is { readonly slot: SwarmAgentSlot; readonly ok: true; readonly text: string } =>
            r.ok,
        );

        if (completedDrafts.length === 0) {
          const failedRecord: SwarmRunRecord = {
            ...currentRecord,
            status: "failed",
            completedAt: yield* nowIso,
          };
          yield* persistCurrent(failedRecord);
          return failedRecord;
        }

        const failedOutputs = currentRecord.agentOutputs.filter(
          (out) => out.status === "failed" || out.status === "cancelled",
        );
        const failedPartnerNote = formatFailedPartnersSummary(failedOutputs);

        if (input.pattern === "compare") {
          // Compare pattern: independent parallel replies with zero cross-reading.
          // When one or more partners failed, surface an explicit partial-failure summary.
          const completedRecord: SwarmRunRecord = {
            ...currentRecord,
            status: "completed",
            completedAt: yield* nowIso,
            synthesizedAnswer: failedPartnerNote,
            unresolvedDisagreements: [],
          };
          yield* persistCurrent(completedRecord);
          return completedRecord;
        }

        // Pattern: "review" — Phase 2: Cross-review & disagreement flagging
        yield* persistCurrent({ ...currentRecord, status: "reviewing" });

        const allDisagreements: string[] = [];
        const disagreementSeen = new Set<string>();

        if (completedDrafts.length === 1) {
          yield* updateSlot(completedDrafts[0]!.slot.slotId, (prev) => ({
            ...prev,
            reviewNotes:
              failedPartnerNote ?? "Cross-review skipped: only 1 agent completed a draft.",
          }));
        } else {
          yield* Effect.forEach(
            completedDrafts,
            ({ slot }) =>
              Effect.gen(function* () {
                if (yield* Ref.get(cancelRequested)) return;
                const reviewPrompt = buildCrossReviewPrompt({
                  reviewer: slot,
                  userPrompt: input.prompt,
                  drafts: completedDrafts.map((d) => ({ slot: d.slot, text: d.text })),
                });
                const reviewExit = yield* runSlotSerialized(
                  {
                    runId,
                    phase: "review",
                    slot,
                    prompt: reviewPrompt,
                    contextPolicy: input.contextPolicy,
                    projectId: input.projectId,
                    allowedTools,
                    includeHistory: false,
                    includeWorkspaceFiles,
                    includeMemoryIds: effectiveMemoryIds,
                    runtimeModeCeiling: "approval-required",
                  },
                  "120 seconds",
                ).pipe(Effect.exit);

                if (reviewExit._tag === "Success" && Option.isSome(reviewExit.value)) {
                  const reviewNotes = reviewExit.value.value.text;
                  const disagreements = extractDisagreements(reviewNotes);
                  for (const item of disagreements) {
                    const key = item.toLowerCase();
                    if (!disagreementSeen.has(key)) {
                      disagreementSeen.add(key);
                      allDisagreements.push(item);
                    }
                  }
                  yield* updateSlot(slot.slotId, (prev) => ({
                    ...prev,
                    reviewNotes,
                    disagreements,
                  }));
                } else if (reviewExit._tag === "Success" && Option.isNone(reviewExit.value)) {
                  yield* updateSlot(slot.slotId, (prev) => ({
                    ...prev,
                    reviewNotes: "Cross-review skipped: timed out.",
                  }));
                } else if (
                  reviewExit._tag === "Failure" &&
                  !Cause.hasInterruptsOnly(reviewExit.cause)
                ) {
                  const err = Cause.squash(reviewExit.cause);
                  const message = err instanceof Error ? err.message : String(err);
                  yield* updateSlot(slot.slotId, (prev) => ({
                    ...prev,
                    reviewNotes: `Cross-review skipped: ${message}`,
                  }));
                }
              }),
            { concurrency: "unbounded" },
          );
        }

        if (yield* Ref.get(cancelRequested)) {
          const cancelledRecord: SwarmRunRecord = {
            ...currentRecord,
            status: "cancelled",
            completedAt: yield* nowIso,
          };
          yield* persistCurrent(cancelledRecord);
          return cancelledRecord;
        }

        // Phase 3: Synthesize final answer
        yield* persistCurrent({
          ...currentRecord,
          status: "synthesizing",
          unresolvedDisagreements: allDisagreements,
        });

        const synthesizerSlot = completedDrafts[0]!.slot;
        const synthesisPrompt = buildSynthesisPrompt({
          userPrompt: input.prompt,
          drafts: completedDrafts.map((d) => {
            const output = currentRecord.agentOutputs.find((o) => o.slotId === d.slot.slotId);
            return {
              slot: d.slot,
              draftText: d.text,
              reviewNotes: output?.reviewNotes,
              disagreements: output?.disagreements,
            };
          }),
          failedSlots: failedOutputs.map((out) => ({
            roleName: out.roleName,
            model: out.model,
            error: out.error,
          })),
          unresolvedDisagreements: allDisagreements,
        });

        const synthExit = yield* runSlotSerialized(
          {
            runId,
            phase: "synthesize",
            slot: synthesizerSlot,
            prompt: synthesisPrompt,
            contextPolicy: input.contextPolicy,
            projectId: input.projectId,
            allowedTools,
            includeHistory: false,
            includeWorkspaceFiles,
            includeMemoryIds: effectiveMemoryIds,
            runtimeModeCeiling: "approval-required",
          },
          "120 seconds",
        ).pipe(Effect.exit);

        const completedAt = yield* nowIso;
        const synthResult =
          synthExit._tag === "Success" && Option.isSome(synthExit.value)
            ? synthExit.value.value
            : null;
        if (synthResult === null) {
          if (
            (synthExit._tag === "Failure" && Cause.hasInterruptsOnly(synthExit.cause)) ||
            (yield* Ref.get(cancelRequested))
          ) {
            const cancelledRecord: SwarmRunRecord = {
              ...currentRecord,
              status: "cancelled",
              completedAt,
            };
            yield* persistCurrent(cancelledRecord);
            return cancelledRecord;
          }
          // Fall back to structured concatenation if synthesis call fails or times out.
          const fallbackSynthesis = [
            completedDrafts.map((d) => `**${d.slot.roleName}:** ${d.text}`).join("\n\n"),
            ...(failedPartnerNote ? [failedPartnerNote] : []),
          ].join("\n\n");
          const finalRecord: SwarmRunRecord = {
            ...currentRecord,
            status: "completed",
            completedAt,
            synthesizedAnswer: fallbackSynthesis,
            unresolvedDisagreements: allDisagreements,
          };
          yield* persistCurrent(finalRecord);
          return finalRecord;
        }

        const synthesizedText =
          failedPartnerNote !== null && !synthResult.text.toLowerCase().includes("did not complete")
            ? `${synthResult.text}\n\n${failedPartnerNote}`
            : synthResult.text;
        const finalRecord: SwarmRunRecord = {
          ...currentRecord,
          status: "completed",
          completedAt,
          synthesizedAnswer: synthesizedText,
          unresolvedDisagreements: allDisagreements,
        };
        yield* persistCurrent(finalRecord);
        return finalRecord;
      });

      const backgroundEffect = runEffect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const persisted = yield* store.getRun(runId).pipe(Effect.orElseSucceed(() => null));
            const base = persisted ?? currentRecord;
            if (
              base.status === "completed" ||
              base.status === "failed" ||
              base.status === "cancelled"
            ) {
              return;
            }
            const wasCancelled =
              Cause.hasInterruptsOnly(cause) || (yield* Ref.get(cancelRequested));
            const finishedAt = yield* nowIso;
            const nextRecord: SwarmRunRecord = {
              ...base,
              status: wasCancelled ? "cancelled" : "failed",
              completedAt: finishedAt,
              agentOutputs: base.agentOutputs.map((out) =>
                out.status === "queued" || out.status === "running"
                  ? { ...out, status: wasCancelled ? "cancelled" : "failed" }
                  : out,
              ),
            };
            yield* store.updateRun(nextRecord).pipe(Effect.ignore);
          }),
        ),
        Effect.ensuring(
          Ref.update(activeRuns, (map) => {
            const next = new Map(map);
            next.delete(runId);
            return next;
          }),
        ),
      );

      const fiber = yield* Effect.forkIn(backgroundEffect, swarmScope);
      yield* Ref.set(fiberRef, fiber);

      return currentRecord;
    });

    const cancel: SwarmService["Service"]["cancel"] = Effect.fn("SwarmService.cancel")(
      function* (input) {
        const existing = yield* store.getRun(input.runId);
        if (existing === null) {
          return yield* new SwarmError({
            code: "not_found",
            message: `Swarm run "${input.runId}" was not found.`,
          });
        }
        if (
          existing.status === "completed" ||
          existing.status === "failed" ||
          existing.status === "cancelled"
        ) {
          return existing;
        }

        const control = (yield* Ref.get(activeRuns)).get(input.runId);
        if (control !== undefined) {
          yield* Ref.set(control.cancelRequested, true);
          const threads = yield* Ref.get(control.activeThreads);
          if (Option.isSome(threadManagementOpt)) {
            const mgmt = threadManagementOpt.value;
            yield* Effect.forEach(
              threads,
              ({ projectId, threadId }) =>
                mgmt
                  .interruptThread({
                    projectId,
                    commandId: CommandId.make(`swarm-cancel:${input.runId}:${threadId}`),
                    threadId,
                    reason: "Swarm run cancelled by user.",
                  })
                  .pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true },
            );
          }
          const fiber = yield* Ref.get(control.fiber);
          if (fiber !== null) {
            yield* Fiber.interrupt(fiber);
          }
        }

        const latest = yield* store.getRun(input.runId);
        if (latest !== null && latest.status === "cancelled") {
          return latest;
        }
        const base = latest ?? existing;
        const cancelled: SwarmRunRecord = {
          ...base,
          status: "cancelled",
          completedAt: yield* nowIso,
          agentOutputs: base.agentOutputs.map((out) =>
            out.status === "queued" || out.status === "running"
              ? { ...out, status: "cancelled" }
              : out,
          ),
        };
        yield* store.updateRun(cancelled);
        return cancelled;
      },
    );

    const getRun: SwarmService["Service"]["getRun"] = Effect.fn("SwarmService.getRun")(
      function* (input) {
        const runRecord = yield* store.getRun(input.runId);
        if (runRecord === null) {
          return yield* new SwarmError({
            code: "not_found",
            message: `Swarm run "${input.runId}" was not found.`,
          });
        }
        return runRecord;
      },
    );

    const listSaved: SwarmService["Service"]["listSaved"] = Effect.fn("SwarmService.listSaved")(
      function* () {
        const presets = yield* store.listSaved();
        return yield* Effect.forEach(presets, (preset) =>
          preset.builtin
            ? resolveLiveSwarmSlots(preset.agents, "builtin").pipe(
                Effect.map((agents) => ({ ...preset, agents })),
              )
            : Effect.succeed(preset),
        );
      },
    );

    return SwarmService.of({
      run,
      cancel,
      getRun,
      listSaved,
      savePreset: store.savePreset,
      deletePreset: store.deletePreset,
    });
  });

export const layerWithOptions = (options: SwarmServiceOptions = {}) =>
  Layer.effect(SwarmService, makeWithOptions(options));
