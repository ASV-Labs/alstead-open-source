// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  InferenceServerId,
  PersistentModeError,
  PositiveInt,
  ProjectId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  type InferenceServerSnapshot,
  type ServerSettings,
} from "@alstead/contracts";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "@effect/vitest";

import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as PersistentModeStore from "../persistence/PersistentModeStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as OvernightLauncher from "./OvernightLauncher.ts";
import * as PersistentModeService from "./PersistentModeService.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(dir: string): Promise<string> {
  await NodeFSP.mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await NodeFSP.mkdir(NodePath.join(dir, "tests"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(dir, "README.md"), "# Sample Repo\n", "utf8");
  await NodeFSP.writeFile(NodePath.join(dir, "tests", "basic.test.ts"), "// test\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeTestEnv(input: {
  readonly dbPath: string;
  readonly servers?: ReadonlyArray<InferenceServerSnapshot>;
  readonly projectRow?: { readonly projectId: ProjectId; readonly workspaceRoot: string } | null;
  readonly onUpsertScheduledTask?: (arg: unknown) => void;
  readonly onSetCronMetadata?: (arg: {
    readonly taskId: ScheduledTaskId;
    readonly cronExpression: string;
  }) => void;
}) {
  const sqlLayer = NodeSqliteClient.layer({ filename: input.dbPath });
  const servers = input.servers ?? [
    {
      id: InferenceServerId.make("ollama-local"),
      displayName: "Local Ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      status: "ready",
      checkedAt: null,
      models: [{ id: "qwen3.5:9b", servedContextWindow: 65536 }],
      apiProtocols: ["chat-completions"],
      onThisComputer: true,
    },
  ];

  const serverConfigRecord: Record<string, unknown> = {};
  for (const s of servers) {
    serverConfigRecord[s.id] = {
      baseUrl: s.baseUrl,
      enabled: s.enabled,
      displayName: s.displayName,
    };
  }

  const registryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
    current: Effect.succeed(servers),
    streamChanges: Stream.empty,
    refresh: () => Effect.succeed(servers),
    servedContextWindow: () => Effect.succeed(65536),
    publishGatewayQueue: () => Effect.void,
    unloadModel: () =>
      Effect.succeed({
        unloaded: true,
        serverId: InferenceServerId.make("ollama-local"),
        modelId: "qwen3.5:9b",
        message: "Unloaded",
      }),
  });

  const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.succeed({
      inferenceServers: serverConfigRecord,
      providerInstances: {
        ollama_inst: {
          enabled: true,
          driverKind: "ollama",
          config: { inferenceServerId: InferenceServerId.make("ollama-local") },
        },
      },
    } as unknown as ServerSettings),
    updateSettings: () => Effect.die("unused"),
    updateProviderInstance: () => Effect.die("unused"),
    withSettingsSnapshot: () => Effect.die("unused"),
    subscribeChanges: Effect.die("unused"),
    streamChanges: Stream.empty,
  } as unknown as ServerSettingsService.ServerSettingsService["Service"]);

  const projectLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
    apply: () => Effect.void,
    get: (id: ProjectId) =>
      Effect.succeed(
        input.projectRow && input.projectRow.projectId === id
          ? Option.some({
              projectId: input.projectRow.projectId,
              title: "Test Project",
              workspaceRoot: input.projectRow.workspaceRoot,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              createdAt: "2026-12-30T00:00:00.000Z",
              updatedAt: "2026-12-30T00:00:00.000Z",
              deletedAt: null,
            })
          : Option.none(),
      ),
    list: () => Effect.succeed([]),
    findActiveByWorkspaceRoot: () => Effect.succeedNone,
    getShell: () => Effect.succeedNone,
    listShells: () => Effect.succeed([]),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const scheduledTaskLayer = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
    list: () => Effect.succeed({ tasks: [] }),
    subscribeList: () => Stream.empty,
    upsert: (upsertInput: ScheduledTaskUpsertInput) =>
      Effect.sync(() => {
        input.onUpsertScheduledTask?.(upsertInput);
        const id = upsertInput.id ?? ScheduledTaskId.make("scheduled-task:overnight-1");
        return {
          task: {
            id,
            title: upsertInput.title,
            prompt: upsertInput.prompt,
            enabled: upsertInput.enabled,
            schedule: { type: "fixed_time", timeOfDay: "02:00" },
            projectId: upsertInput.projectId,
            threadId: upsertInput.threadId ?? null,
            workspaceStrategy: upsertInput.workspaceStrategy,
            modelSelection: upsertInput.modelSelection,
            runtimeMode: upsertInput.runtimeMode,
            interactionMode: upsertInput.interactionMode,
            createdBy: upsertInput.createdBy ?? "user",
            creationSource: upsertInput.creationSource ?? "web",
            createdAt: "2026-12-30T00:00:00.000Z",
            updatedAt: "2026-12-30T00:00:00.000Z",
            nextRunAt: "2026-12-31T02:00:00.000Z",
            lastRunAt: null,
            lastRunStatus: "never",
            lastRunError: null,
            runCount: 0,
          },
        };
      }),
    setEnabled: () => Effect.die("unused"),
    delete: () => Effect.die("unused"),
    runNow: () => Effect.die("unused"),
    rotateWebhookToken: () => Effect.die("unused"),
    listWebhookDeliveries: () => Effect.die("unused"),
    getWebhookDelivery: () => Effect.die("unused"),
    triggerWebhook: () => Effect.die("unused"),
  } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]);

  const storeLayer = PersistentModeStore.layer.pipe(Layer.provide(sqlLayer));
  const pmLayer = Layer.effect(
    PersistentModeService.PersistentModeService,
    PersistentModeService.makeWith({
      disableSchedulerRegistration: true,
      disableRuntimeProbe: true,
    }),
  ).pipe(Layer.provide(storeLayer), Layer.provide(registryLayer), Layer.provide(settingsLayer));

  const launcherLayer = Layer.effect(
    OvernightLauncher.OvernightLauncher,
    OvernightLauncher.makeWith({
      setTaskCronMetadata: input.onSetCronMetadata
        ? (meta) => Effect.sync(() => input.onSetCronMetadata?.(meta))
        : undefined,
    }),
  ).pipe(
    Layer.provide(pmLayer),
    Layer.provide(registryLayer),
    Layer.provide(settingsLayer),
    Layer.provide(projectLayer),
    Layer.provide(scheduledTaskLayer),
    Layer.provide(sqlLayer),
  );

  return Layer.mergeAll(
    sqlLayer,
    storeLayer,
    pmLayer,
    registryLayer,
    settingsLayer,
    projectLayer,
    scheduledTaskLayer,
    launcherLayer,
  );
}

describe("OvernightLauncher", () => {
  it.effect(
    "launches development presets with isolated Git worktree, catalog model resolution, tokenBudget, runtimeMode, and recurring cron schedule",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => makeTempDir("alstead-overnight-dev-"));
        const repoDir = yield* Effect.promise(() => initTempGitRepo(NodePath.join(dir, "repo")));
        const projectId = ProjectId.make("proj_overnight_1");

        const upsertedInputs: Array<unknown> = [];
        const cronMetaCalls: Array<{
          readonly taskId: ScheduledTaskId;
          readonly cronExpression: string;
        }> = [];

        const env = makeTestEnv({
          dbPath: NodePath.join(dir, "state.sqlite"),
          projectRow: { projectId, workspaceRoot: repoDir },
          onUpsertScheduledTask: (u) => upsertedInputs.push(u),
          onSetCronMetadata: (m) => cronMetaCalls.push(m),
        });

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const launcher = yield* OvernightLauncher.OvernightLauncher;

          const record = yield* launcher.launchOvernight({
            projectId,
            preset: "code_cleanup",
            goal: "Remove unused helper exports in src/",
            worktreeBranch: "overnight/cleanup-test",
            verificationCommand: "pnpm run typecheck",
            maxHours: 6,
            tokenBudget: PositiveInt.make(150_000),
            scheduleCron: "0 2 * * *",
          });

          const session = record.session.session;
          expect(session.taskKind).toBe("development");
          expect(session.timeMode).toBe("time_boxed");
          expect(session.config.serverId).toBe("ollama-local");
          expect(session.config.approvedEndpointUrl).toBe("http://127.0.0.1:11434/v1");
          expect(session.config.model).toBe("qwen3.5:9b");
          expect(session.config.budget.operatingProfile).toBe("overnight");
          expect(session.config.budget.maxRuntimeMs).toBe(6 * 3_600_000);
          expect(session.config.budget.maxTotalTokens).toBe(150_000);
          expect(session.config.budget.runtimeMode).toBe("approval-required");

          expect(session.config.development).toBeDefined();
          expect(session.config.development?.worktreeBranch).toBe("overnight/cleanup-test");
          expect(session.config.development?.shellChecks[0]?.command).toBe("pnpm run typecheck");

          expect(record.scheduledTaskId).toBe("scheduled-task:overnight-1");
          expect(upsertedInputs).toHaveLength(1);
          expect(cronMetaCalls).toEqual([
            {
              taskId: ScheduledTaskId.make("scheduled-task:overnight-1"),
              cronExpression: "0 2 * * *",
            },
          ]);
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "launches research_report preset with local_with_web policy, REPORT.md deliverable, and explicit auto runtimeMode",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => makeTempDir("alstead-overnight-research-"));
        const env = makeTestEnv({
          dbPath: NodePath.join(dir, "state.sqlite"),
        });

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const launcher = yield* OvernightLauncher.OvernightLauncher;

          const record = yield* launcher.launchOvernight({
            preset: "research_report",
            goal: "Compare local SQLite vector index strategies for desktop apps",
            maxHours: 4,
            runtimeMode: "auto",
          });

          const session = record.session.session;
          expect(session.taskKind).toBe("research");
          expect(session.executionPolicy).toBe("local_with_web");
          expect(session.config.budget.operatingProfile).toBe("overnight");
          expect(session.config.budget.runtimeMode).toBe("auto");
          expect(
            session.config.verification.requiredDeliverables.some(
              (d) => d.relativePath === "REPORT.md",
            ),
          ).toBe(true);
          expect(record.scheduledTaskId).toBeUndefined();
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect(
    "fails closed with endpoint_unapproved when no ready local inference server exists",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => makeTempDir("alstead-overnight-no-server-"));
        const env = makeTestEnv({
          dbPath: NodePath.join(dir, "state.sqlite"),
          servers: [
            {
              id: InferenceServerId.make("remote-only"),
              displayName: "Remote",
              baseUrl: "http://192.168.1.50:11434/v1",
              enabled: true,
              status: "ready",
              checkedAt: null,
              models: [{ id: "qwen3.5:9b" }],
              onThisComputer: false,
            },
          ],
        });

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const launcher = yield* OvernightLauncher.OvernightLauncher;
          const result = yield* Effect.result(
            launcher.launchOvernight({
              preset: "bug_hunt",
              goal: "Find race conditions in cache layer",
              maxHours: 2,
            }),
          );
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(result.failure).toBeInstanceOf(PersistentModeError);
            expect(result.failure.code).toBe("endpoint_unapproved");
          }
        }).pipe(Effect.provide(env));
      }),
  );

  it.effect("rejects invalid cron expressions and full-access runtimeMode", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => makeTempDir("alstead-overnight-validation-"));
      const projectId = ProjectId.make("proj_val");
      const repoDir = yield* Effect.promise(() => initTempGitRepo(NodePath.join(dir, "repo")));
      const env = makeTestEnv({
        dbPath: NodePath.join(dir, "state.sqlite"),
        projectRow: { projectId, workspaceRoot: repoDir },
      });

      yield* Effect.gen(function* () {
        yield* runMigrations();
        const launcher = yield* OvernightLauncher.OvernightLauncher;

        const badCron = yield* Effect.result(
          launcher.launchOvernight({
            projectId,
            preset: "feature_build",
            goal: "Add export feature",
            maxHours: 3,
            scheduleCron: "invalid-cron",
          }),
        );
        expect(badCron._tag).toBe("Failure");
        if (badCron._tag === "Failure") {
          expect(badCron.failure.code).toBe("invalid_config");
        }

        const fullAccess = yield* Effect.result(
          launcher.launchOvernight({
            projectId,
            preset: "feature_build",
            goal: "Add export feature",
            maxHours: 3,
            runtimeMode: "full-access" as unknown as "approval-required",
          }),
        );
        expect(fullAccess._tag).toBe("Failure");
        if (fullAccess._tag === "Failure") {
          expect(fullAccess.failure.code).toBe("policy_violation");
        }
      }).pipe(Effect.provide(env));
    }),
  );
});
