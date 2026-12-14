// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GitCommandError,
  InferenceServerId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProjectMutationError,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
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
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as CoworkService from "./cowork/CoworkService.ts";
import { runMigrations } from "./persistence/Migrations.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import {
  createGuestGuardedVcsAndProjectHandlers,
  hasCompatibleOrchestrationProtocol,
  resolveAvailableEditorsForConfig,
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

it.effect(
  "blocks all 6 Freeze/Revoke WS paths (vcs.pull, vcs.createWorktree, vcs.removeWorktree, vcs.createRef, vcs.switchRef, projects.mutate) for frozen and revoked guest sessions",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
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

        const guest = yield* cowork.createGuestSession({
          projectCwd: repoDir,
          projectName: "LockoutRepo",
          ownerHandle: "@alice",
          delegatedByHandle: "@charles",
          agentId: "claude-sonnet",
          slug: "ws-guard-test",
          accessTier: "L3",
          boundPrincipalId: "mcp-client:alice-ws-1",
        });
        const guestWorktreeAbs = NodePath.join(repoDir, guest.worktreeRelPath);
        const guestProjectId = ProjectId.make("prj-guest-lockout");

        let underlyingCalls = 0;
        const handlers = createGuestGuardedVcsAndProjectHandlers({
          assertGuestAccess: (input) => cowork.assertGuestTargetAllowed(input),
          getExistingProjectRoot: (projectId) =>
            Effect.succeed(
              projectId === guestProjectId ? Option.some(guestWorktreeAbs) : Option.none(),
            ),
          executeProjectMutation: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "ok";
            }),
          pullCurrentBranch: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "pulled";
            }),
          createWorktree: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "created-wt";
            }),
          removeWorktree: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "removed-wt";
            }),
          createRef: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "created-ref";
            }),
          switchRef: () =>
            Effect.sync(() => {
              underlyingCalls += 1;
              return "switched-ref";
            }),
          refreshGitStatus: () => Effect.void,
        });

        const invokeAllSix = () =>
          Effect.gen(function* () {
            const pull = yield* handlers.vcsPull({ cwd: guestWorktreeAbs }).pipe(Effect.result);
            const createWt = yield* handlers
              .vcsCreateWorktree({
                cwd: repoDir,
                refName: guest.branchName,
                path: guestWorktreeAbs,
              })
              .pipe(Effect.result);
            const removeWt = yield* handlers
              .vcsRemoveWorktree({
                cwd: repoDir,
                path: guestWorktreeAbs,
              })
              .pipe(Effect.result);
            const createRef = yield* handlers
              .vcsCreateRef({
                cwd: guestWorktreeAbs,
                refName: guest.branchName,
              })
              .pipe(Effect.result);
            const switchRef = yield* handlers
              .vcsSwitchRef({
                cwd: repoDir,
                refName: guest.branchName,
              })
              .pipe(Effect.result);
            const mutateProj = yield* handlers
              .projectsMutate({
                type: "project.update",
                commandId: CommandId.make("cmd-guest-mutate"),
                projectId: guestProjectId,
                title: "Edited while locked",
              })
              .pipe(Effect.result);
            return { pull, createWt, removeWt, createRef, switchRef, mutateProj };
          });

        // 1. Active guest session: all 6 handlers pass through to underlying VCS/project operations
        const activeResults = yield* invokeAllSix();
        assert.isTrue(Result.isSuccess(activeResults.pull));
        assert.isTrue(Result.isSuccess(activeResults.createWt));
        assert.isTrue(Result.isSuccess(activeResults.removeWt));
        assert.isTrue(Result.isSuccess(activeResults.createRef));
        assert.isTrue(Result.isSuccess(activeResults.switchRef));
        assert.isTrue(Result.isSuccess(activeResults.mutateProj));
        assert.equal(underlyingCalls, 6);

        // 2. Frozen guest session: ALL 6 handlers fail closed and make ZERO underlying calls
        yield* cowork.freezeGuestSession({ sessionId: guest.sessionId });
        underlyingCalls = 0;
        const frozenResults = yield* invokeAllSix();
        for (const [label, res] of [
          ["vcsPull", frozenResults.pull],
          ["vcsCreateWorktree", frozenResults.createWt],
          ["vcsRemoveWorktree", frozenResults.removeWt],
          ["vcsCreateRef", frozenResults.createRef],
          ["vcsSwitchRef", frozenResults.switchRef],
        ] as const) {
          assert.isTrue(Result.isFailure(res), `${label} must block while frozen`);
          if (Result.isFailure(res)) {
            assert.isTrue(isGitCommandError(res.failure), `${label} must return GitCommandError`);
            assert.include(res.failure.detail.toLowerCase(), "frozen");
          }
        }
        assert.isTrue(
          Result.isFailure(frozenResults.mutateProj),
          "projectsMutate must block while frozen",
        );
        if (Result.isFailure(frozenResults.mutateProj)) {
          assert.isTrue(isProjectMutationError(frozenResults.mutateProj.failure));
          assert.include(frozenResults.mutateProj.failure.message.toLowerCase(), "frozen");
        }
        assert.equal(underlyingCalls, 0);

        // 3. Revoked guest session: ALL 6 handlers fail closed and make ZERO underlying calls
        yield* cowork.revokeGuestSession({ sessionId: guest.sessionId });
        underlyingCalls = 0;
        const revokedResults = yield* invokeAllSix();
        for (const [label, res] of [
          ["vcsPull", revokedResults.pull],
          ["vcsCreateWorktree", revokedResults.createWt],
          ["vcsRemoveWorktree", revokedResults.removeWt],
          ["vcsCreateRef", revokedResults.createRef],
          ["vcsSwitchRef", revokedResults.switchRef],
        ] as const) {
          assert.isTrue(Result.isFailure(res), `${label} must block while revoked`);
          if (Result.isFailure(res)) {
            assert.isTrue(isGitCommandError(res.failure), `${label} must return GitCommandError`);
            assert.include(res.failure.detail.toLowerCase(), "revoked");
          }
        }
        assert.isTrue(
          Result.isFailure(revokedResults.mutateProj),
          "projectsMutate must block while revoked",
        );
        if (Result.isFailure(revokedResults.mutateProj)) {
          assert.isTrue(isProjectMutationError(revokedResults.mutateProj.failure));
          assert.include(revokedResults.mutateProj.failure.message.toLowerCase(), "revoked");
        }
        assert.equal(underlyingCalls, 0);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true }));
      }
    }).pipe(
      Effect.provide(
        Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
);
