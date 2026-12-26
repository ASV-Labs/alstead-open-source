import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@alstead/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ThreadHandlers from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it.effect(
  "confines alstead_thread_search and run_scheduled_task_now to the calling thread's project",
  () =>
    Effect.gen(function* () {
      const ownProjectId = ProjectId.make("project:own");
      const foreignProjectId = ProjectId.make("project:foreign");
      const threadId = ThreadId.make("thread:own");
      const ownTaskId = ScheduledTaskId.make("task:own");
      const foreignTaskId = ScheduledTaskId.make("task:foreign");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const runNowCalls: string[] = [];

      const caller: OrchestrationV2ThreadShell = {
        ...liveThreadShell(threadId),
        projectId: ownProjectId,
        providerInstanceId,
      };

      const threadScope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("env-thread-scope"),
        requestNamespace: "provider:own",
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
        thread: { threadId, providerSessionId: "session:own", providerInstanceId },
        client: undefined,
      };

      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(id === threadId ? caller : null),
        }),
        Layer.mock(ThreadSearch.ThreadSearch)({
          search: () =>
            Effect.succeed({
              matches: [
                {
                  projectId: ownProjectId,
                  threadId: ThreadId.make("thread:match-own"),
                  source: "user",
                  snippet: "secret",
                  messageCreatedAt: "2026-01-01T00:00:00.000Z",
                },
                {
                  projectId: foreignProjectId,
                  threadId: ThreadId.make("thread:match-foreign"),
                  source: "user",
                  snippet: "secret",
                  messageCreatedAt: "2026-01-01T00:00:00.000Z",
                },
              ] as never,
            }),
        }),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({
          list: () =>
            Effect.succeed({
              tasks: [
                {
                  id: ownTaskId,
                  projectId: ownProjectId,
                  threadId: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  lastRunStatus: "succeeded",
                  runCount: 1,
                  nextRunAt: null,
                },
                {
                  id: foreignTaskId,
                  projectId: foreignProjectId,
                  threadId: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  lastRunStatus: "succeeded",
                  runCount: 1,
                  nextRunAt: null,
                },
              ] as never,
            }),
          runNow: ({ id }) => {
            runNowCalls.push(id);
            return Effect.succeed({
              task: {
                id,
                projectId: id === ownTaskId ? ownProjectId : foreignProjectId,
                threadId: null,
                lastRunStatus: "succeeded",
                runCount: 2,
                nextRunAt: null,
              } as never,
            });
          },
        }),
        NodeCrypto.layer,
      );

      const toolkit = yield* ThreadToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(dependencies)),
        ),
      );

      // 1. Thread search with foreign projectId is denied.
      const foreignSearch = (yield* toolkit
        .handle("alstead_thread_search", { query: "secret", projectId: foreignProjectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;
      expect(foreignSearch).toMatchObject({ code: "capability_denied" });

      // 2. Thread search with omitted projectId only returns own project matches.
      const ownSearch = (yield* toolkit
        .handle("alstead_thread_search", { query: "secret" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result as {
        readonly matches: ReadonlyArray<{ readonly projectId: ProjectId }>;
      };
      expect(ownSearch.matches.map((m) => m.projectId)).toEqual([ownProjectId]);

      // 3. run_scheduled_task_now on a foreign project's task is denied without executing it.
      const foreignRun = (yield* toolkit
        .handle("run_scheduled_task_now", { taskId: foreignTaskId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;
      expect(foreignRun).toMatchObject({ code: "capability_denied" });
      expect(runNowCalls).toEqual([]);

      // 4. run_scheduled_task_now on own project's task succeeds.
      const ownRun = (yield* toolkit
        .handle("run_scheduled_task_now", { taskId: ownTaskId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result as {
        readonly taskId: ScheduledTaskId;
      };
      expect(ownRun.taskId).toBe(ownTaskId);
      expect(runNowCalls).toEqual([ownTaskId]);
    }),
);

it.effect(
  "denies run_scheduled_task_now when target task exceeds caller runtimeMode or interactionMode",
  () =>
    Effect.gen(function* () {
      const ownProjectId = ProjectId.make("project:own");
      const threadId = ThreadId.make("thread:supervised");
      const fullAccessTaskId = ScheduledTaskId.make("task:full-access");
      const defaultInteractionTaskId = ScheduledTaskId.make("task:default-interaction");
      const matchingTaskId = ScheduledTaskId.make("task:matching");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const runNowCalls: string[] = [];

      const runWithCaller = (
        runtimeMode: "approval-required" | "full-access",
        interactionMode: "plan" | "default",
      ) =>
        Effect.gen(function* () {
          const caller: OrchestrationV2ThreadShell = {
            ...liveThreadShell(threadId, { runtimeMode, interactionMode }),
            projectId: ownProjectId,
            providerInstanceId,
          };
          const threadScope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("env-thread-scope"),
            requestNamespace: "provider:supervised",
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
            thread: { threadId, providerSessionId: "session:supervised", providerInstanceId },
            client: undefined,
          };
          const dependencies = Layer.mergeAll(
            Layer.succeed(McpInvocationContext.McpInvocationContext, threadScope),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(id === threadId ? caller : null),
            }),
            Layer.mock(ThreadSearch.ThreadSearch)({
              search: () => Effect.succeed({ matches: [] }),
            }),
            Layer.mock(ScheduledTasks.ScheduledTaskService)({
              list: () =>
                Effect.succeed({
                  tasks: [
                    {
                      id: fullAccessTaskId,
                      projectId: ownProjectId,
                      threadId: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      lastRunStatus: "succeeded",
                      runCount: 1,
                      nextRunAt: null,
                    },
                    {
                      id: defaultInteractionTaskId,
                      projectId: ownProjectId,
                      threadId: null,
                      runtimeMode: "approval-required",
                      interactionMode: "default",
                      lastRunStatus: "succeeded",
                      runCount: 1,
                      nextRunAt: null,
                    },
                    {
                      id: matchingTaskId,
                      projectId: ownProjectId,
                      threadId: null,
                      runtimeMode: "approval-required",
                      interactionMode: "plan",
                      lastRunStatus: "succeeded",
                      runCount: 1,
                      nextRunAt: null,
                    },
                  ] as never,
                }),
              runNow: ({ id }) => {
                runNowCalls.push(id);
                return Effect.succeed({
                  task: {
                    id,
                    projectId: ownProjectId,
                    threadId: null,
                    runtimeMode: "approval-required",
                    interactionMode: "plan",
                    lastRunStatus: "succeeded",
                    runCount: 2,
                    nextRunAt: null,
                  } as never,
                });
              },
            }),
            NodeCrypto.layer,
          );
          const toolkit = yield* ThreadToolkit.pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(
                Layer.provide(dependencies),
              ),
            ),
          );
          return (taskId: ScheduledTaskId) =>
            toolkit.handle("run_scheduled_task_now", { taskId }).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.provide(dependencies),
              Effect.map((chunks) => chunks.at(-1)?.result),
            );
        });

      const callSupervisedDefault = yield* runWithCaller("approval-required", "default");
      const escalation = yield* callSupervisedDefault(fullAccessTaskId);
      expect(escalation).toMatchObject({ code: "capability_denied" });
      expect(runNowCalls).toEqual([]);

      const callPlan = yield* runWithCaller("full-access", "plan");
      const interactionEscalation = yield* callPlan(defaultInteractionTaskId);
      expect(interactionEscalation).toMatchObject({ code: "capability_denied" });
      expect(runNowCalls).toEqual([]);

      const callFullAccess = yield* runWithCaller("full-access", "default");
      const allowed = yield* callFullAccess(matchingTaskId);
      expect(allowed).toMatchObject({ taskId: matchingTaskId });
      expect(runNowCalls).toEqual([matchingTaskId]);
    }),
);
