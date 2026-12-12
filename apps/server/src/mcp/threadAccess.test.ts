import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  MAX_DELEGATION_DEPTH,
  assertDelegationDepthWithinLimit,
  assertProjectWithinScope,
  assertTargetWithinLimits,
  computeDelegationDepth,
  loadCaller,
  readThread,
  resolveProjectId,
} from "./threadAccess.ts";

const projectA = ProjectId.make("project:alpha");
const projectB = ProjectId.make("project:beta");

const shellInProject = (
  id: ThreadId,
  projectId: ProjectId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id),
  projectId,
  ...overrides,
});

const makeThreadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const makeOAuthClientScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: "client:oauth-1",
  thread: undefined,
  client: {
    sessionId: "oauth-1",
    label: "External MCP Client",
    access: "full-access",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const makeThreadsLayer = (shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
    getProjectThreadRecords: (input) => {
      const shell = shells.get(input.threadId);
      if (shell === undefined || shell.projectId !== input.projectId) {
        return Effect.fail({ _tag: "ThreadManagementThreadNotFoundError" } as never);
      }
      return Effect.succeed(idleThreadProjection(shell) as never);
    },
  });

describe("threadAccess project containment and delegation depth (SEC-006)", () => {
  const threadA1 = ThreadId.make("thread:a1");
  const threadA2 = ThreadId.make("thread:a2");
  const threadB1 = ThreadId.make("thread:b1");

  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [threadA1, shellInProject(threadA1, projectA)],
    [threadA2, shellInProject(threadA2, projectA)],
    [threadB1, shellInProject(threadB1, projectB)],
  ]);

  it.effect("allows thread-scoped MCP tokens to read and target their own project", () =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      assert.equal(caller.limits.projectId, projectA);
      assert.equal(yield* resolveProjectId(caller, undefined), projectA);
      assert.equal(yield* resolveProjectId(caller, projectA), projectA);
      yield* assertProjectWithinScope(caller, projectA);
      yield* assertTargetWithinLimits(caller.limits, {
        runtimeMode: "full-access",
        interactionMode: "default",
        projectId: projectA,
      });

      const { projection } = yield* readThread(threadA2);
      assert.equal(projection.thread.id, threadA2);
      assert.equal(projection.thread.projectId, projectA);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, makeThreadScope(threadA1)),
      Effect.provide(makeThreadsLayer(shells)),
    ),
  );

  it.effect("rejects cross-project access for thread-scoped MCP tokens", () =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();

      const projectError = yield* Effect.flip(resolveProjectId(caller, projectB));
      assert.instanceOf(projectError, OrchestratorMcpFailure);
      assert.equal(projectError.code, "capability_denied");

      const targetError = yield* Effect.flip(
        assertTargetWithinLimits(caller.limits, {
          runtimeMode: "approval-required",
          interactionMode: "default",
          projectId: projectB,
        }),
      );
      assert.instanceOf(targetError, OrchestratorMcpFailure);
      assert.equal(targetError.code, "capability_denied");

      const readError = yield* Effect.flip(readThread(threadB1));
      assert.instanceOf(readError, OrchestratorMcpFailure);
      assert.equal(readError.code, "capability_denied");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, makeThreadScope(threadA1)),
      Effect.provide(makeThreadsLayer(shells)),
    ),
  );

  it.effect("keeps external OAuth clients able to target explicit projects", () =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      assert.isUndefined(caller.caller);
      assert.isUndefined(caller.limits.projectId);
      assert.equal(yield* resolveProjectId(caller, projectB), projectB);
      const { projection } = yield* readThread(threadB1);
      assert.equal(projection.thread.id, threadB1);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, makeOAuthClientScope()),
      Effect.provide(makeThreadsLayer(shells)),
    ),
  );

  it.effect("enforces a maximum delegation depth cap of 3 and handles cycles safely", () => {
    const root = ThreadId.make("thread:d0");
    const d1 = ThreadId.make("thread:d1");
    const d2 = ThreadId.make("thread:d2");
    const d3 = ThreadId.make("thread:d3");
    const cycleA = ThreadId.make("thread:cycle-a");
    const cycleB = ThreadId.make("thread:cycle-b");

    const chainShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [root, shellInProject(root, projectA)],
      [
        d1,
        shellInProject(d1, projectA, {
          lineage: { rootThreadId: root, parentThreadId: root, relationshipToParent: "subagent" },
        }),
      ],
      [
        d2,
        shellInProject(d2, projectA, {
          lineage: { rootThreadId: root, parentThreadId: d1, relationshipToParent: "subagent" },
        }),
      ],
      [
        d3,
        shellInProject(d3, projectA, {
          lineage: { rootThreadId: root, parentThreadId: d2, relationshipToParent: "subagent" },
        }),
      ],
      [
        cycleA,
        shellInProject(cycleA, projectA, {
          lineage: {
            rootThreadId: cycleA,
            parentThreadId: cycleB,
            relationshipToParent: "subagent",
          },
        }),
      ],
      [
        cycleB,
        shellInProject(cycleB, projectA, {
          lineage: {
            rootThreadId: cycleA,
            parentThreadId: cycleA,
            relationshipToParent: "subagent",
          },
        }),
      ],
    ]);

    return Effect.gen(function* () {
      assert.equal(MAX_DELEGATION_DEPTH, 3);

      // Depth 2 is allowed to spawn a depth-3 child (< 3)
      const callerAtD2 = yield* loadCaller().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeThreadScope(d2)),
      );
      assert.equal(yield* computeDelegationDepth(callerAtD2), 2);
      yield* assertDelegationDepthWithinLimit(callerAtD2);

      // Depth 3 is rejected (>= 3)
      const callerAtD3 = yield* loadCaller().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeThreadScope(d3)),
      );
      assert.equal(yield* computeDelegationDepth(callerAtD3), 3);
      const limitError = yield* Effect.flip(assertDelegationDepthWithinLimit(callerAtD3));
      assert.instanceOf(limitError, OrchestratorMcpFailure);
      assert.equal(limitError.code, "capability_denied");

      // Cyclic parent pointers terminate safely without hanging
      const callerInCycle = yield* loadCaller().pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeThreadScope(cycleA)),
      );
      const cycleDepth = yield* computeDelegationDepth(callerInCycle);
      assert.isAtMost(cycleDepth, MAX_DELEGATION_DEPTH + 1);
    }).pipe(Effect.provide(makeThreadsLayer(chainShells)));
  });
});
