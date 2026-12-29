// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  CommandId,
  COWORK_WS_METHODS,
  GitCommandError,
  InferenceServerId,
  IsoDateTime,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProjectMutationError,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  WS_METHODS,
} from "@alstead/contracts";
import * as AcpRegistryRuntimeCoordinator from "@alstead/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@alstead/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@alstead/provider-core/server/ProviderLatestVersions";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CoworkService from "./cowork/CoworkService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import { runMigrations } from "./persistence/Migrations.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import {
  hasCompatibleOrchestrationProtocol,
  layerWsRpc,
  layerWsWorkshopRpc,
  makeBoundedTerminalStream,
  resolveAvailableEditorsForConfig,
  ServerWsWorkshopRpcGroup,
  ServerWsWorkspaceRpcGroup,
  shouldUseBoundedThreadSnapshot,
  withLateEditorConfig,
} from "./ws.ts";

it("accepts only the current orchestration protocol before websocket RPC setup", () => {
  assert.isTrue(
    hasCompatibleOrchestrationProtocol(
      new URL(`https://host.test/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`),
    ),
  );
  assert.isFalse(hasCompatibleOrchestrationProtocol(new URL("https://host.test/ws")));
  assert.isFalse(
    hasCompatibleOrchestrationProtocol(
      new URL(`https://host.test/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION - 1}`),
    ),
  );
});

it("keeps full thread snapshot fallback unless the client opts into bounded history", () => {
  assert.isFalse(shouldUseBoundedThreadSnapshot({}));
  assert.isFalse(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: false }));
  assert.isTrue(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: true }));
});

it.effect("does not block server config when editor discovery never resolves", () =>
  Effect.gen(function* () {
    const discoveryInterrupted = yield* Deferred.make<void>();
    const responseFiber = yield* resolveAvailableEditorsForConfig(
      Effect.never.pipe(
        Effect.onInterrupt(() => Deferred.succeed(discoveryInterrupted, undefined)),
      ),
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust(Duration.seconds(5));

    const availableEditors = yield* Fiber.join(responseFiber);
    yield* Deferred.await(discoveryInterrupted);
    assert.deepEqual(availableEditors, []);
  }),
);

// Only the fields the late-editor fold reads or rewrites.
const snapshotConfig = (fields: Partial<ServerConfig>) =>
  ({ availableEditors: [], settings: {}, ...fields }) as unknown as ServerConfig;

const settingsUpdated = (settings: object): ServerConfigStreamEvent => ({
  version: 1,
  type: "settingsUpdated",
  payload: { settings: settings as ServerConfig["settings"] },
});

it.effect("resends late editors without rolling back updates already sent", () =>
  Effect.gen(function* () {
    const settingsSent = yield* Deferred.make<void>();
    const events = yield* withLateEditorConfig(
      snapshotConfig({ settings: { enableProviderUpdateChecks: true } as never }),
      Stream.make(settingsUpdated({ enableProviderUpdateChecks: false })),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        // Holds the late snapshot until the settings change has gone out.
        resolveFileManagerRevealKind: () =>
          Deferred.await(settingsSent).pipe(Effect.as("file-explorer" as const)),
      },
    ).pipe(
      Stream.tap((event) =>
        event.type === "settingsUpdated" ? Deferred.succeed(settingsSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const [first, second] = Array.from(events);
    assert.equal(events.length, 2);
    assert.equal(first?.type, "settingsUpdated");
    assert.equal(second?.type, "snapshot");
    if (second?.type === "snapshot") {
      assert.deepEqual(second.config.availableEditors, ["file-manager"]);
      assert.equal(second.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(second.config.settings, { enableProviderUpdateChecks: false } as never);
    }
  }),
);

it.effect("keeps probed inference servers in a late snapshot", () =>
  Effect.gen(function* () {
    const statusesSent = yield* Deferred.make<void>();
    const servers = [
      {
        id: InferenceServerId.make("rtx"),
        displayName: "rtx",
        baseUrl: "http://rtx.test:8080/v1",
        enabled: true,
        status: "ready" as const,
        checkedAt: "2026-11-08T00:00:00.000Z",
        models: [{ id: "glm-4.6", servedContextWindow: 131072 }],
      },
    ];
    const events = yield* withLateEditorConfig(
      snapshotConfig({ inferenceServers: [] }),
      Stream.make({
        version: 1,
        type: "providerStatuses",
        payload: { providers: [], inferenceServers: servers },
      } satisfies ServerConfigStreamEvent),
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () => Deferred.await(statusesSent).pipe(Effect.as(undefined)),
      },
    ).pipe(
      Stream.tap((event) =>
        event.type === "providerStatuses" ? Deferred.succeed(statusesSent, undefined) : Effect.void,
      ),
      Stream.runCollect,
    );

    const late = Array.from(events).find((event) => event.type === "snapshot");
    assert.deepEqual(late?.type === "snapshot" ? late.config.inferenceServers : undefined, servers);
  }),
);

it.effect("sends no late snapshot when the scan matches the snapshot", () =>
  Effect.gen(function* () {
    const events = yield* withLateEditorConfig(
      snapshotConfig({ availableEditors: ["vscode"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["vscode"]),
        resolveFileManagerRevealKind: () => Effect.succeed(undefined),
      },
    ).pipe(Stream.runCollect);

    assert.equal(events.length, 0);
  }),
);

it.effect("resends a file manager reveal kind that missed the snapshot", () =>
  Effect.gen(function* () {
    const events = yield* withLateEditorConfig(
      snapshotConfig({ availableEditors: ["file-manager"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
      },
    ).pipe(Stream.runCollect);

    const [late] = Array.from(events);
    assert.equal(events.length, 1);
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.shellRevealInFileManagerKind, "file-explorer");
    }
  }),
);

// The real launcher on Windows over a filesystem whose probes park until
// released, like a host too busy to finish discovery inside the snapshot timeout.
const makeParkedWindowsLauncher = Effect.gen(function* () {
  const parkedProbes = yield* Queue.unbounded<void>();
  const release = yield* Deferred.make<void>();
  const launcher = yield* ExternalLauncher.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          stat: () =>
            Queue.offer(parkedProbes, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ type: "File" } as FileSystem.File.Info),
            ),
        }),
        Path.layer,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
        ),
      ),
    ),
  );
  const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { PATH: "C:\\t3-late-editors-test", PATHEXT: ".EXE" },
          }),
        ),
      ),
    );
  return {
    editors: {
      resolveAvailableEditors: () => onWindows(launcher.resolveAvailableEditors()),
      resolveFileManagerRevealKind: () => onWindows(launcher.resolveFileManagerRevealKind()),
    },
    probeParked: Queue.take(parkedProbes),
    releaseProbes: Deferred.succeed(release, undefined),
  };
});

it.effect("recovers editors after a real scan outlasts the config timeout", () =>
  Effect.gen(function* () {
    const { editors, probeParked, releaseProbes } = yield* makeParkedWindowsLauncher;

    const snapshotFiber = yield* resolveAvailableEditorsForConfig(
      editors.resolveAvailableEditors(),
    ).pipe(Effect.forkChild);
    yield* probeParked;
    yield* TestClock.adjust(Duration.seconds(5));
    const snapshotEditors = yield* Fiber.join(snapshotFiber);
    assert.deepEqual(snapshotEditors, []);

    const lateFiber = yield* withLateEditorConfig(
      snapshotConfig({ availableEditors: snapshotEditors }),
      Stream.empty,
      editors,
    ).pipe(Stream.runCollect, Effect.forkChild);
    yield* releaseProbes;

    const [late] = Array.from(yield* Fiber.join(lateFiber));
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.availableEditors.includes("vscode"), true);
    }
  }).pipe(Effect.scoped),
);

it.effect("recovers a reveal kind whose real probe outlasts the config timeout", () =>
  Effect.gen(function* () {
    const { editors, probeParked, releaseProbes } = yield* makeParkedWindowsLauncher;

    // The snapshot's bounded probe timed out: file manager, but no reveal kind.
    const lateFiber = yield* withLateEditorConfig(
      snapshotConfig({ availableEditors: ["file-manager"] }),
      Stream.empty,
      {
        resolveAvailableEditors: () => Effect.succeed(["file-manager"]),
        resolveFileManagerRevealKind: editors.resolveFileManagerRevealKind,
      },
    ).pipe(Stream.runCollect, Effect.forkChild);
    yield* probeParked;
    yield* TestClock.adjust(Duration.seconds(6));
    yield* releaseProbes;

    const [late] = Array.from(yield* Fiber.join(lateFiber));
    assert.equal(late?.type, "snapshot");
    if (late?.type === "snapshot") {
      assert.equal(late.config.shellRevealInFileManagerKind, "file-explorer");
    }
  }).pipe(Effect.scoped),
);

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const isGitCommandError = Schema.is(GitCommandError);
const isProjectMutationError = Schema.is(ProjectMutationError);

const UNUSED_WS_RPC_SERVICE_KEYS: ReadonlyArray<string> = [
  "@alstead/shared/relayClient",
  AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator.key,
  AcpRegistrySupport.AcpRegistryCatalog.key,
  Crypto.Crypto.key,
  ProviderLatestVersions.ProviderLatestVersions.key,
  "@alstead/server/agentBoard/AgentBoardService",
  "@alstead/server/alsteadBoardSync/AlsteadBoardSync",
  "@alstead/server/auth/EnvironmentAuth",
  "@alstead/server/auth/PairingGrantStore",
  "@alstead/server/auth/SessionStore",
  "@alstead/server/checkpointing/CheckpointDiffQuery",
  "@alstead/server/cloud/selfUpdate/ServerSelfUpdate",
  "@alstead/server/config/ServerConfig",
  "@alstead/server/device/DeviceService",
  "@alstead/server/diagnostics/ProcessDiagnostics",
  "@alstead/server/diagnostics/ProcessResourceMonitor",
  "@alstead/server/environment/DirectEndpoints",
  "@alstead/server/environment/RemoteOpenTargets",
  "@alstead/server/environment/ServerEnvironment",
  "@alstead/server/environmentTheme/EnvironmentThemeService",
  "@alstead/server/inference/InferenceDiscovery",
  "@alstead/server/inference/InferenceImageChecks",
  "@alstead/server/inference/InferenceModelPull",
  "@alstead/server/inference/InferenceServerRegistry",
  "@alstead/server/inference/InferenceStops",
  "@alstead/server/inference/LocalComputeTelemetry",
  "@alstead/server/keybindings",
  "@alstead/server/localModels/LocalModels",
  "@alstead/server/mcpApps/McpAppRequests",
  "@alstead/server/morningBrief/MorningBriefService",
  "@alstead/server/observability/OtlpEndpointCheck",
  "@alstead/server/orchestration-v2/Orchestrator/OrchestratorV2",
  "@alstead/server/orchestration-v2/ProjectStore/ProjectStoreV2",
  "@alstead/server/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2",
  "@alstead/server/orchestration-v2/PullRequestSyncReactor",
  "@alstead/server/orchestration-v2/ThreadLaunchService",
  "@alstead/server/orchestration-v2/ThreadManagementService",
  "@alstead/server/orchestration-v2/ThreadSearch",
  "@alstead/server/persistence/InferenceRequests/InferenceRequestLog",
  "@alstead/server/persistence/OrchestrationEventStore",
  "@alstead/server/preview/Manager/PreviewManager",
  "@alstead/server/preview/PortScanner/PortDiscovery",
  "@alstead/server/process/externalLauncher",
  "@alstead/server/project/AgentSessionImporter",
  "@alstead/server/project/AgentSessionScanner",
  "@alstead/server/project/ManagedProjectFolders",
  "@alstead/server/project/ProjectCloneTracker",
  "@alstead/server/project/ProjectSetupScriptRunner",
  "@alstead/server/project/RepositoryIdentityResolver",
  "@alstead/server/project/WorktreeSetupTracker",
  "@alstead/server/provider/AntigravityInstallation",
  "@alstead/server/provider/CodexInstallation",
  "@alstead/server/provider/ModelManifest",
  "@alstead/server/provider/ProviderAuthService",
  "@alstead/server/provider/ProviderInstanceRegistry",
  "@alstead/server/provider/ProviderRegistry",
  "@alstead/server/provider/providerMaintenanceRunner",
  "@alstead/server/pullRequest/PullRequestReviewGuideService",
  "@alstead/server/resourceTelemetry/ComputerHardware",
  "@alstead/server/resourceTelemetry/HostResources",
  "@alstead/server/resourceTelemetry/ResourceTelemetry",
  "@alstead/server/review/ReviewService",
  "@alstead/server/scheduledTasks/ScheduledTaskService",
  "@alstead/server/secrets/SecretRequests",
  "@alstead/server/security/SecurityScanService",
  "@alstead/server/serverLifecycleEvents",
  "@alstead/server/sourceControl/SourceControlDiscovery",
  "@alstead/server/sourceControl/SourceControlRepositoryService",
  "@alstead/server/storageCleanup",
  "@alstead/server/terminal/Manager/TerminalManager",
  "@alstead/server/usage/UsageLimitSources",
  "@alstead/server/usage/UsageService",
  "@alstead/server/vcs/VcsProvisioningService",
  "@alstead/server/workspace/WorkspaceEntries",
  "@alstead/server/workspace/WorkspaceFileSystem",
];

function buildLayerWithFallbackContext<ROut, E, RIn>(
  layer: Layer.Layer<ROut, E, RIn>,
  baseContext: Context.Context<never>,
  explicitEntries: ReadonlyArray<readonly [string, unknown]>,
): Effect.Effect<Context.Context<ROut>, E, Scope.Scope> {
  const inertStub = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        return () => Effect.die(`unexpected call to unstubbed service method: ${String(prop)}`);
      },
    },
  );
  const serviceMap = new Map<string, unknown>(baseContext.mapUnsafe);
  for (const key of UNUSED_WS_RPC_SERVICE_KEYS) {
    if (!serviceMap.has(key)) {
      serviceMap.set(key, inertStub);
    }
  }
  for (const [key, value] of explicitEntries) {
    serviceMap.set(key, value);
  }
  return Layer.build(layer).pipe(Effect.provideContext(Context.makeUnsafe<RIn>(serviceMap)));
}

it.effect(
  "wires all 6 live ws.ts Freeze/Revoke RPC handlers (vcs.pull, vcs.createWorktree, vcs.removeWorktree, vcs.createRef, vcs.switchRef, projects.mutate) through the guest lockout guard",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pathService = yield* Path.Path;
      const cowork = CoworkService.makeCoworkService(sql);
      const repoDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-ws-lockout-")),
      );

      try {
        yield* Effect.promise(async () => {
          await execFileAsync("git", ["-C", repoDir, "init"]);
          await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
          await execFileAsync("git", ["-C", repoDir, "config", "user.email", "tester@example.com"]);
          await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "# Lockout Test\n", "utf8");
          await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
          await execFileAsync("git", ["-C", repoDir, "commit", "-m", "init"]);
        });

        yield* cowork.upsertPolicy({
          projectCwd: repoDir,
          projectName: "LockoutRepo",
          agentHandle: "@lockout-concierge",
          accessTier: "L3",
        });

        const guest = yield* cowork.createGuestSession(
          {
            projectCwd: repoDir,
            projectName: "LockoutRepo",
            ownerHandle: "@alice",
            delegatedByHandle: "@charles",
            agentId: "claude-sonnet",
            slug: "ws-guard-test",
            accessTier: "L3",
          },
          { boundPrincipalId: "mcp-client:alice-ws-1" },
        );
        const guestWorktreeAbs = NodePath.join(repoDir, guest.worktreeRelPath);
        const guestProjectId = ProjectId.make("prj-guest-lockout");
        const nowIso = IsoDateTime.make("2026-12-14T00:00:00.000Z");

        let underlyingCalls = 0;
        const fakeProject = {
          id: guestProjectId,
          title: "LockoutRepo Guest",
          workspaceRoot: guestWorktreeAbs,
          defaultModelSelection: null,
          scripts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        };

        const serverSettings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.ServerSettingsService.layerTest({})),
        );

        const baseContext = yield* Effect.context<never>();
        const liveWsBuilt = yield* buildLayerWithFallbackContext(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("sess-live-ws-test"),
              subject: "desktop-owner",
              method: "bearer-access-token",
              scopes: AuthAdministrativeScopes,
            },
            { surface: "desktop" },
            {} as never,
            {} as never,
          ),
          baseContext,
          [
            [SqlClient.SqlClient.key, sql],
            [Path.Path.key, pathService],
            [CoworkService.CoworkService.key, cowork],
            [ServerSettings.ServerSettingsService.key, serverSettings],
            [
              BackgroundPolicy.BackgroundPolicy.key,
              {
                removeRpcClient: () => Effect.void,
              },
            ],
            [
              PullRequestService.PullRequestService.key,
              {
                withRoutingCredential: <A, E, R>(_input: unknown, effect: Effect.Effect<A, E, R>) =>
                  effect,
              },
            ],
            [
              VcsStatusBroadcaster.VcsStatusBroadcaster.key,
              {
                refreshStatus: () => Effect.void,
              },
            ],
            [
              ServerRuntimeStartup.ServerRuntimeStartup.key,
              {
                enqueueCommand: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
              },
            ],
            [
              ProjectService.ProjectService.key,
              {
                getById: (projectId: ProjectId) =>
                  Effect.succeed(
                    projectId === guestProjectId ? Option.some(fakeProject) : Option.none(),
                  ),
                update: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                    return fakeProject;
                  }),
              },
            ],
            [
              GitWorkflowService.GitWorkflowService.key,
              {
                pullCurrentBranch: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                    return {
                      status: "pulled" as const,
                      refName: guest.branchName,
                      upstreamRef: null,
                    };
                  }),
                createWorktree: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                    return {
                      worktree: {
                        path: guestWorktreeAbs,
                        refName: guest.branchName,
                      },
                    };
                  }),
                removeWorktree: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                  }),
                createRef: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                    return { refName: guest.branchName };
                  }),
                switchRef: () =>
                  Effect.sync(() => {
                    underlyingCalls += 1;
                    return { refName: guest.branchName };
                  }),
              },
            ],
          ],
        );

        const client = yield* RpcTest.makeClient(ServerWsWorkspaceRpcGroup).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeedContext(liveWsBuilt),
              RpcAuthorization.layer(AuthAdministrativeScopes),
              rpcInstrumentationLayer,
            ),
          ),
        );

        const invokeAllSix = () =>
          Effect.gen(function* () {
            const pull = yield* client[WS_METHODS.vcsPull]({ cwd: guestWorktreeAbs }).pipe(
              Effect.result,
            );
            const createWt = yield* client[WS_METHODS.vcsCreateWorktree]({
              cwd: repoDir,
              refName: guest.branchName,
              path: guestWorktreeAbs,
            }).pipe(Effect.result);
            const removeWt = yield* client[WS_METHODS.vcsRemoveWorktree]({
              cwd: repoDir,
              path: guestWorktreeAbs,
            }).pipe(Effect.result);
            const createRef = yield* client[WS_METHODS.vcsCreateRef]({
              cwd: guestWorktreeAbs,
              refName: guest.branchName,
            }).pipe(Effect.result);
            const switchRef = yield* client[WS_METHODS.vcsSwitchRef]({
              cwd: repoDir,
              refName: guest.branchName,
            }).pipe(Effect.result);
            const mutateProj = yield* client[WS_METHODS.projectsMutate]({
              type: "project.update",
              commandId: CommandId.make("cmd-guest-mutate"),
              projectId: guestProjectId,
              title: "Edited while locked",
            }).pipe(Effect.result);
            return { pull, createWt, removeWt, createRef, switchRef, mutateProj };
          });

        // 1. Active guest session: all 6 live RPC handlers reach their underlying services
        const activeResults = yield* invokeAllSix();
        assert.isTrue(Result.isSuccess(activeResults.pull));
        assert.isTrue(Result.isSuccess(activeResults.createWt));
        assert.isTrue(Result.isSuccess(activeResults.removeWt));
        assert.isTrue(Result.isSuccess(activeResults.createRef));
        assert.isTrue(Result.isSuccess(activeResults.switchRef));
        assert.isTrue(Result.isSuccess(activeResults.mutateProj));
        assert.equal(underlyingCalls, 6);

        // 2. Frozen guest session: ALL 6 live RPC handlers fail closed and make ZERO underlying calls
        yield* cowork.freezeGuestSession({ sessionId: guest.sessionId });
        underlyingCalls = 0;
        const frozenResults = yield* invokeAllSix();
        const frozenVcsEntries: ReadonlyArray<readonly [string, Result.Result<unknown, unknown>]> =
          [
            ["vcsPull", frozenResults.pull],
            ["vcsCreateWorktree", frozenResults.createWt],
            ["vcsRemoveWorktree", frozenResults.removeWt],
            ["vcsCreateRef", frozenResults.createRef],
            ["vcsSwitchRef", frozenResults.switchRef],
          ];
        for (const [label, res] of frozenVcsEntries) {
          assert.isTrue(Result.isFailure(res), `${label} must block while frozen`);
          if (Result.isFailure(res)) {
            assert.isTrue(isGitCommandError(res.failure), `${label} must return GitCommandError`);
            if (isGitCommandError(res.failure)) {
              assert.include(res.failure.detail.toLowerCase(), "frozen");
            }
          }
        }
        assert.isTrue(
          Result.isFailure(frozenResults.mutateProj),
          "projectsMutate must block while frozen",
        );
        if (Result.isFailure(frozenResults.mutateProj)) {
          assert.isTrue(isProjectMutationError(frozenResults.mutateProj.failure));
          if (isProjectMutationError(frozenResults.mutateProj.failure)) {
            assert.include(frozenResults.mutateProj.failure.message.toLowerCase(), "frozen");
          }
        }
        assert.equal(underlyingCalls, 0);

        // 3. Revoked guest session: ALL 6 live RPC handlers fail closed and make ZERO underlying calls
        yield* cowork.revokeGuestSession({ sessionId: guest.sessionId });
        underlyingCalls = 0;
        const revokedResults = yield* invokeAllSix();
        const revokedVcsEntries: ReadonlyArray<readonly [string, Result.Result<unknown, unknown>]> =
          [
            ["vcsPull", revokedResults.pull],
            ["vcsCreateWorktree", revokedResults.createWt],
            ["vcsRemoveWorktree", revokedResults.removeWt],
            ["vcsCreateRef", revokedResults.createRef],
            ["vcsSwitchRef", revokedResults.switchRef],
          ];
        for (const [label, res] of revokedVcsEntries) {
          assert.isTrue(Result.isFailure(res), `${label} must block while revoked`);
          if (Result.isFailure(res)) {
            assert.isTrue(isGitCommandError(res.failure), `${label} must return GitCommandError`);
            if (isGitCommandError(res.failure)) {
              assert.include(res.failure.detail.toLowerCase(), "revoked");
            }
          }
        }
        assert.isTrue(
          Result.isFailure(revokedResults.mutateProj),
          "projectsMutate must block while revoked",
        );
        if (Result.isFailure(revokedResults.mutateProj)) {
          assert.isTrue(isProjectMutationError(revokedResults.mutateProj.failure));
          if (isProjectMutationError(revokedResults.mutateProj.failure)) {
            assert.include(revokedResults.mutateProj.failure.message.toLowerCase(), "revoked");
          }
        }
        assert.equal(underlyingCalls, 0);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          Path.layer,
          Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
    ),
);

it.effect(
  "wires live ws.ts cowork RPC handlers so non-owners cannot create/freeze/revoke guest sessions or bypass freezes while host owners retain full control",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cowork = CoworkService.makeCoworkService(sql);
      const repoDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-ws-cowork-rpc-")),
      );

      try {
        yield* Effect.promise(async () => {
          await execFileAsync("git", ["-C", repoDir, "init"]);
          await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
          await execFileAsync("git", ["-C", repoDir, "config", "user.email", "tester@example.com"]);
          await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "# Cowork RPC Test\n");
          await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
          await execFileAsync("git", ["-C", repoDir, "commit", "-m", "init"]);
        });

        yield* cowork.upsertPolicy({
          projectCwd: repoDir,
          projectName: "LiveWorkshopRepo",
          agentHandle: "@live-concierge",
          accessTier: "L3",
          publishedSummary: "LiveWorkshopRepo deploys via signed release bundles.",
        });

        const serverSettings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.ServerSettingsService.layerTest({})),
        );

        const baseContext = yield* Effect.context<never>();
        const workshopEntries: ReadonlyArray<readonly [string, unknown]> = [
          [CoworkService.CoworkService.key, cowork],
          [ServerSettings.ServerSettingsService.key, serverSettings],
          [
            ProjectStore.ProjectStoreV2.key,
            {
              listShells: () => Effect.succeed([{ workspaceRoot: repoDir }]),
            },
          ],
          [
            ThreadManagementService.ThreadManagementService.key,
            {
              readShellSnapshot: () => Effect.succeed(Effect.succeed({ threads: [] })),
            },
          ],
        ];

        const guestWsSession = {
          sessionId: AuthSessionId.make("sess-paired-guest-1"),
          subject: "one-time-token",
          method: "bearer-access-token" as const,
          scopes: AuthStandardClientScopes,
        };
        const hostWsSession = {
          sessionId: AuthSessionId.make("sess-host-owner-1"),
          subject: "cli-issued-session",
          method: "bearer-access-token" as const,
          scopes: AuthAdministrativeScopes,
        };

        const guestBuilt = yield* buildLayerWithFallbackContext(
          layerWsWorkshopRpc(guestWsSession),
          baseContext,
          workshopEntries,
        );
        const hostBuilt = yield* buildLayerWithFallbackContext(
          layerWsWorkshopRpc(hostWsSession),
          baseContext,
          workshopEntries,
        );

        const guestClient = yield* RpcTest.makeClient(ServerWsWorkshopRpcGroup).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeedContext(guestBuilt),
              RpcAuthorization.layer(guestWsSession.scopes),
              rpcInstrumentationLayer,
            ),
          ),
        );
        const hostClient = yield* RpcTest.makeClient(ServerWsWorkshopRpcGroup).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeedContext(hostBuilt),
              RpcAuthorization.layer(hostWsSession.scopes),
              rpcInstrumentationLayer,
            ),
          ),
        );

        // 1. Host owner creates a guest session; non-owner CANNOT self-mint a bound session,
        //    freeze/revoke someone else's session, or edit Co-Work policy.
        const hostCreatedGuest = yield* hostClient[COWORK_WS_METHODS.coworkCreateGuestSession]({
          projectCwd: repoDir,
          projectName: "LiveWorkshopRepo",
          ownerHandle: "@carol",
          delegatedByHandle: "@charles",
          agentId: "codex",
          slug: "unbound-by-host",
          accessTier: "L3",
        });
        assert.isUndefined(hostCreatedGuest.boundPrincipalId);

        const nonOwnerCreateAttempt = yield* guestClient[
          COWORK_WS_METHODS.coworkCreateGuestSession
        ]({
          projectCwd: repoDir,
          projectName: "LiveWorkshopRepo",
          ownerHandle: "@guest",
          delegatedByHandle: "@guest",
          agentId: "claude-sonnet",
          slug: "self-mint-attempt",
          accessTier: "L3",
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(nonOwnerCreateAttempt));

        const nonOwnerFreezeAttempt = yield* guestClient[
          COWORK_WS_METHODS.coworkFreezeGuestSession
        ]({
          sessionId: hostCreatedGuest.sessionId,
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(nonOwnerFreezeAttempt));

        const nonOwnerRevokeAttempt = yield* guestClient[
          COWORK_WS_METHODS.coworkRevokeGuestSession
        ]({
          sessionId: hostCreatedGuest.sessionId,
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(nonOwnerRevokeAttempt));

        const nonOwnerPolicyAttempt = yield* guestClient[COWORK_WS_METHODS.coworkUpsertPolicy]({
          projectCwd: repoDir,
          projectName: "LiveWorkshopRepo",
          accessTier: "L0",
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(nonOwnerPolicyAttempt));

        // 2. Host owner freezes the unbound session -> non-owner query is blocked even with
        //    "one-time-token" label, and non-owner STILL cannot self-mint a session to bypass it,
        //    while host owner is NEVER locked out of their own project root.
        yield* hostClient[COWORK_WS_METHODS.coworkFreezeGuestSession]({
          sessionId: hostCreatedGuest.sessionId,
        });
        const blockedGuestQuery = yield* guestClient[COWORK_WS_METHODS.coworkQuery]({
          projectCwd: repoDir,
          callerHandle: "@disguised-handle",
          prompt: "How does LiveWorkshopRepo deploy?",
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(blockedGuestQuery));

        const selfMintBypassAttempt = yield* guestClient[
          COWORK_WS_METHODS.coworkCreateGuestSession
        ]({
          projectCwd: repoDir,
          projectName: "LiveWorkshopRepo",
          ownerHandle: "@bypass",
          delegatedByHandle: "@bypass",
          agentId: "claude-sonnet",
          slug: "bypass-freeze",
          accessTier: "L3",
        }).pipe(Effect.result);
        assert.isTrue(Result.isFailure(selfMintBypassAttempt));

        const hostOwnerQuery = yield* hostClient[COWORK_WS_METHODS.coworkQuery]({
          projectCwd: repoDir,
          callerHandle: "@charles",
          prompt: "How does LiveWorkshopRepo deploy?",
        });
        assert.include(hostOwnerQuery.answer, "signed release bundles");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
);

it.effect(
  "bounds terminal attach/observe stream buffering so slow clients cannot grow unbounded",
  () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<(event: number) => Effect.Effect<void>>();
      let unsubscribed = false;
      const stream = makeBoundedTerminalStream<number, never>(
        (listener) =>
          Deferred.succeed(subscribed, listener).pipe(
            Effect.as(() => {
              unsubscribed = true;
            }),
          ),
        4,
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(stream);
          const emit = yield* Deferred.await(subscribed);

          // Emit more events than the queue capacity without pulling.
          // With a sliding bounded queue, offers never block and retain only the latest items.
          for (let i = 1; i <= 10; i += 1) {
            yield* emit(i);
          }

          const batch = yield* pull;
          assert.deepEqual(batch, [7, 8, 9, 10]);
        }),
      );

      assert.isTrue(unsubscribed);
    }),
);

it.effect(
  "bounds live subscribeTerminalEvents and subscribeTerminalMetadata RPC streams with sliding eviction",
  () =>
    Effect.gen(function* () {
      let eventUnsubscribed = false;
      let metadataUnsubscribed = false;
      const sql = yield* SqlClient.SqlClient;
      const pathService = yield* Path.Path;
      const cowork = CoworkService.makeCoworkService(sql);
      const serverSettings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.ServerSettingsService.layerTest({})),
      );
      const baseContext = yield* Effect.context<never>();

      const liveWsBuilt = yield* buildLayerWithFallbackContext(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("sess-terminal-stream-bounds"),
            subject: "desktop-owner",
            method: "bearer-access-token",
            scopes: AuthAdministrativeScopes,
          },
          { surface: "desktop" },
          {} as never,
          {} as never,
        ),
        baseContext,
        [
          [SqlClient.SqlClient.key, sql],
          [Path.Path.key, pathService],
          [CoworkService.CoworkService.key, cowork],
          [ServerSettings.ServerSettingsService.key, serverSettings],
          [BackgroundPolicy.BackgroundPolicy.key, { removeRpcClient: () => Effect.void }],
          [
            PullRequestService.PullRequestService.key,
            {
              withRoutingCredential: <A, E, R>(_input: unknown, effect: Effect.Effect<A, E, R>) =>
                effect,
            },
          ],
          [VcsStatusBroadcaster.VcsStatusBroadcaster.key, { refreshStatus: () => Effect.void }],
          [
            ServerRuntimeStartup.ServerRuntimeStartup.key,
            { enqueueCommand: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
          ],
          [ProjectService.ProjectService.key, {}],
          [GitWorkflowService.GitWorkflowService.key, {}],
          [
            TerminalManager.TerminalManager.key,
            {
              subscribe: (listener: (event: TerminalEvent) => Effect.Effect<void>) =>
                Effect.forEach(
                  Array.from({ length: 300 }, (_, idx) => idx + 1),
                  (i) =>
                    listener({
                      type: "cleared",
                      threadId: "thr-bound",
                      terminalId: `term-${i}`,
                      sequence: i,
                    }),
                  { discard: true },
                ).pipe(
                  Effect.as(() => {
                    eventUnsubscribed = true;
                  }),
                ),
              subscribeMetadata: (
                listener: (event: TerminalMetadataStreamEvent) => Effect.Effect<void>,
              ) =>
                Effect.forEach(
                  Array.from({ length: 300 }, (_, idx) => idx + 1),
                  (i) =>
                    listener({
                      type: "remove",
                      threadId: "thr-bound",
                      terminalId: `term-${i}`,
                    }),
                  { discard: true },
                ).pipe(
                  Effect.as(() => {
                    metadataUnsubscribed = true;
                  }),
                ),
            },
          ],
        ],
      );

      const client = yield* RpcTest.makeClient(ServerWsWorkspaceRpcGroup).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeedContext(liveWsBuilt),
            RpcAuthorization.layer(AuthAdministrativeScopes),
            rpcInstrumentationLayer,
          ),
        ),
      );

      const events = yield* client[WS_METHODS.subscribeTerminalEvents]({}).pipe(
        Stream.take(256),
        Stream.runCollect,
      );
      assert.strictEqual(events.length, 256);
      assert.strictEqual(events[0]?.terminalId, "term-45");
      assert.strictEqual(events.at(-1)?.terminalId, "term-300");
      assert.isTrue(eventUnsubscribed);

      const metadata = yield* client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
        Stream.take(256),
        Stream.runCollect,
      );
      assert.strictEqual(metadata.length, 256);
      assert.strictEqual(metadata[0]?.type, "remove");
      if (metadata[0]?.type === "remove") assert.strictEqual(metadata[0].terminalId, "term-45");
      const last = metadata.at(-1);
      assert.strictEqual(last?.type, "remove");
      if (last?.type === "remove") assert.strictEqual(last.terminalId, "term-300");
      assert.isTrue(metadataUnsubscribed);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Path.layer,
          Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
    ),
);
