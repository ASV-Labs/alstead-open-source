import type { ProjectionRecordField } from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";

import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationMcp from "./OrchestratorMcpService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

/** Decider string rejections are public; wrapped storage and hydration causes are not. */
export const dispatchFailure = (
  error: OrchestratorV2Error | ThreadManagement.ThreadManagementProviderInstanceDisabledError,
) =>
  error._tag === "ThreadManagementProviderInstanceDisabledError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : (error._tag === "OrchestratorDispatchError" ||
          error._tag === "OrchestratorCommandRejectedError") &&
        typeof error.cause === "string" &&
        error.cause.length > 0
      ? new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: Array.from(error.cause).slice(0, 1000).join(""),
        })
      : unavailable();

/**
 * The most a caller may hand to the threads it targets. A thread caller is
 * capped by its own thread's modes; an OAuth client by the ceiling chosen
 * when it was approved.
 */
export const MAX_DELEGATION_DEPTH = 3;

export interface CallerLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly projectId?: ProjectId | undefined;
}

export interface Caller {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  /** The calling thread, absent for a client signed in from outside Haven. */
  readonly caller: OrchestrationV2ThreadShell | undefined;
  readonly limits: CallerLimits;
}

export const cannotControlThreads = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "This credential cannot control threads.",
  });

export const readCaller = Effect.fn("mcp.readCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.capabilities.has("orchestration")) {
    return yield* cannotControlThreads();
  }
  return yield* loadCaller();
});

/**
 * The caller and its limits, whichever tools its credential grants. Tools
 * check their own capability; `McpToolAccess` uses this for every tool.
 */
export const loadCaller = Effect.fn("mcp.loadCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (scope.thread === undefined) {
    return {
      scope,
      threads,
      caller: undefined,
      limits: {
        runtimeMode: McpInvocationContext.clientRuntimeModeCeiling(scope.client),
        interactionMode: "default",
      },
    } satisfies Caller;
  }
  const caller = yield* threads
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return {
    scope,
    threads,
    caller,
    limits: {
      runtimeMode: caller.runtimeMode,
      interactionMode: caller.interactionMode,
      projectId: caller.projectId,
    },
  } satisfies Caller;
});

/**
 * Thread-scoped MCP credentials are confined to their own project by default so
 * a compromised or delegated thread in Project A cannot cross into Project B.
 * External OAuth clients (`caller === undefined`) are not bound to a thread's
 * project.
 */
export const assertProjectWithinScope = (
  context: Pick<Caller, "caller">,
  targetProjectId: ProjectId,
) =>
  context.caller !== undefined && context.caller.projectId !== targetProjectId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `This thread-scoped MCP credential is confined to project ${context.caller.projectId} and cannot access project ${targetProjectId}.`,
        }),
      )
    : Effect.void;

/**
 * Counts how many subagent delegation hops separate the calling thread from
 * its root, guarding against cycles.
 */
export const computeDelegationDepth = Effect.fn("mcp.computeDelegationDepth")(function* (
  context: Pick<Caller, "caller" | "threads">,
) {
  if (context.caller === undefined) return 0;
  const visited = new Set<ThreadId>([context.caller.id]);
  let current: OrchestrationV2ThreadShell | null = context.caller;
  let depth = 0;
  while (current !== null && current.lineage.parentThreadId !== null) {
    if (current.lineage.relationshipToParent === "subagent") {
      depth += 1;
    }
    const parentId: ThreadId = current.lineage.parentThreadId;
    if (visited.has(parentId) || depth > MAX_DELEGATION_DEPTH) {
      break;
    }
    visited.add(parentId);
    const parentShell: OrchestrationV2ThreadShell | null = yield* context.threads
      .getThreadShell(parentId)
      .pipe(Effect.mapError(unavailable));
    current = parentShell;
  }
  return depth;
});

/** Enforces that subagent delegation depth never exceeds `MAX_DELEGATION_DEPTH` (3). */
export const assertDelegationDepthWithinLimit = Effect.fn("mcp.assertDelegationDepthWithinLimit")(
  function* (context: Pick<Caller, "caller" | "threads">, maxDepth = MAX_DELEGATION_DEPTH) {
    const effectiveMax = Math.min(maxDepth, MAX_DELEGATION_DEPTH);
    const depth = yield* computeDelegationDepth(context);
    if (depth >= effectiveMax) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Delegation depth limit (${effectiveMax}) reached; cannot delegate further from this thread.`,
      });
    }
  },
);

/**
 * A caller may change another thread only if that thread runs within the
 * caller's own modes and (for thread-scoped tokens) belongs to the same project.
 * Its own thread is always within them.
 */
export const assertTargetWithinLimits = (
  limits: CallerLimits,
  target: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly projectId?: ProjectId | undefined;
  },
) =>
  (limits.projectId !== undefined &&
  target.projectId !== undefined &&
  target.projectId !== limits.projectId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: `This thread-scoped MCP credential is confined to project ${limits.projectId} and cannot target threads in project ${target.projectId}.`,
        }),
      )
    : Effect.void
  ).pipe(
    Effect.andThen(OrchestrationMcp.resolveRuntimeMode(limits.runtimeMode, target.runtimeMode)),
    Effect.andThen(
      OrchestrationMcp.resolveInteractionMode(limits.interactionMode, target.interactionMode),
    ),
    Effect.asVoid,
  );

/**
 * A thread caller acts only while it owns a live run of a thread that is not
 * archived, so a provider token that outlived its session cannot act. An
 * OAuth client has no run; its session and ceiling are its authority.
 */
export function assertLiveCaller({ caller, scope }: Caller) {
  if (caller === undefined) return Effect.void;
  return caller.archivedAt !== null ||
    caller.activeRunId === null ||
    caller.providerInstanceId !== scope.thread?.providerInstanceId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling provider no longer owns an active thread run.",
        }),
      )
    : Effect.void;
}

/**
 * Actions that change the environment itself (projects, preferences) need full
 * access: a thread caller in full-access/default mode, or a client approved
 * with a full-access ceiling.
 */
export const assertFullAccess = (context: Caller, message: string) =>
  context.limits.runtimeMode === "full-access" && context.limits.interactionMode === "default"
    ? Effect.void
    : Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message }));

/** A target project: the one passed (within scope), else the calling thread's. */
export const resolveProjectId = (context: Caller, projectId: ProjectId | undefined) =>
  projectId !== undefined
    ? assertProjectWithinScope(context, projectId).pipe(Effect.as(projectId))
    : context.caller !== undefined
      ? Effect.succeed(context.caller.projectId)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass projectId: this MCP client is not running inside a Workshop thread.",
          }),
        );

/** A target thread: the one passed, else the calling thread. */
const resolveThreadId = (context: Caller, threadId: ThreadId | undefined) =>
  threadId !== undefined
    ? Effect.succeed(threadId)
    : context.caller !== undefined
      ? Effect.succeed(context.caller.id)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "target_required",
            message: "Pass threadId: this MCP client is not running inside a Workshop thread.",
          }),
        );

/** Load a target thread anywhere in the environment; an omitted id means the calling thread. */
export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = []) {
  const context = yield* readCaller();
  const targetId = yield* resolveThreadId(context, threadId);
  const shell = yield* context.threads.getThreadShell(targetId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The thread was not found.",
    });
  }
  yield* assertProjectWithinScope(context, shell.projectId);
  const projection = yield* context.threads
    .getProjectThreadRecords({ projectId: shell.projectId, threadId: targetId }, fields, {
      turnItemTypes: ["user_input_request"],
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found.",
            })
          : unavailable(),
      ),
    );
  return { ...context, projection };
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const crypto = yield* Crypto.Crypto;
  return CommandId.make(`mcp:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`);
});
