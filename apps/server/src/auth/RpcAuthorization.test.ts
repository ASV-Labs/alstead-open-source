import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthStandardClientScopes,
  COWORK_WS_METHODS,
  DEFAULT_SERVER_SETTINGS,
  InferenceServerId,
  ProviderDriverKind,
  ProviderInstanceId,
  SECURITY_SCAN_WS_METHODS,
  ThreadId,
  AuthOrchestrationOperateScope,
  ORCHESTRATION_V2_WS_METHODS,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthPreviewOperateScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  WS_METHODS,
  WsRpcGroup,
  clientRpcRequiredScopes,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("requires operate access to stop a workflow", () => {
    expect(requiredScopeForRpcMethod(ORCHESTRATION_V2_WS_METHODS.stopWorkflow)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("authorizes background policy reporting and observation deliberately", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverReportClientActivity)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverReportHostPowerState)).toBe(
      AuthEnvironmentMaintainScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetBackgroundPolicy)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.subscribeBackgroundPolicy)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("allows relay status reads without granting relay installation access", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.cloudGetRelayClientStatus)).toBe(
      AuthRelayReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.cloudInstallRelayClient)).toBe(AuthRelayWriteScope);
  });

  it("requires permission to operate on a thread before uploading feedback", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.providerUploadFeedback)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("requires write access to import agent session history", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.agentSessionsScan)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.agentSessionsImport)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates ACP Registry discovery from provisioning", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverSearchAcpRegistry)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareAcpRegistryAgent)).toBe(
      AuthProvidersManageScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverUninstallAcpRegistryManagedBinary)).toBe(
      AuthProvidersManageScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverAcceptAcpRegistryUrlAuth)).toBe(
      AuthProvidersManageScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverListAcpRegistrySessions)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverImportAcpRegistrySession)).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverLogoutAcpRegistry)).toBe(
      AuthProvidersManageScope,
    );
  });

  it("reads the reviewer menu under the same scope as the pull request it belongs to", () => {
    // The candidate list is a read like the detail beside it, and asking somebody for a review is
    // a write like every other pull request operation.
    expect(requiredScopeForRpcMethod(WS_METHODS.pullRequestsChecks)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.pullRequestsReviewerCandidates)).toBe(
      requiredScopeForRpcMethod(WS_METHODS.pullRequestsDetail),
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.pullRequestsRequestReviewers)).toBe(
      requiredScopeForRpcMethod(WS_METHODS.pullRequestsComment),
    );
  });

  it("requires source control writes to start, retry, or cancel project clones", () => {
    for (const method of [
      WS_METHODS.projectCloneStart,
      WS_METHODS.projectCloneRetry,
      WS_METHODS.projectCloneCancel,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthSourceControlWriteScope);
    }
    expect(requiredScopeForRpcMethod(WS_METHODS.subscribeProjectClones)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("separates viewing pull request file progress from writing it", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.pullRequestsFilesViewed)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.pullRequestsSetFilesViewed)).toBe(
      AuthSourceControlWriteScope,
    );
  });

  it("separates preview control from observation", () => {
    for (const method of [
      WS_METHODS.previewOpen,
      WS_METHODS.previewNavigate,
      WS_METHODS.previewResize,
      WS_METHODS.previewRefresh,
      WS_METHODS.previewClose,
      WS_METHODS.previewReportStatus,
      WS_METHODS.previewAdjust,
      WS_METHODS.previewClearProfile,
      WS_METHODS.previewReportProfiles,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthPreviewOperateScope);
    }
    for (const method of [
      WS_METHODS.previewList,
      WS_METHODS.subscribePreviewEvents,
      WS_METHODS.subscribeDiscoveredLocalServers,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [
      WS_METHODS.terminalObserve,
      WS_METHODS.subscribeTerminalEvents,
      WS_METHODS.subscribeTerminalMetadata,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalRestart,
      WS_METHODS.terminalClose,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("lets anyone who can read status re-probe registered inference servers", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverRefreshInferenceServers)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("lets anyone who can read status read what the inference gateway measured", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetInferenceUsage)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetThreadInferenceRequest)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetThreadInferenceStop)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("needs the grant that edits model servers to check whether a model reads images", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverCheckInferenceModelImages)).toBe(
      AuthProvidersManageScope,
    );
  });

  it("needs the grant that registers model servers to look for them on the server's computer", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverDiscoverInferenceServers)).toBe(
      AuthProvidersManageScope,
    );
  });

  it("reads the server's hardware with read access, and pulls models only with the provider grant", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetComputerHardware)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPullInferenceModel)).toBe(
      AuthProvidersManageScope,
    );
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
    {
      scopes: [AuthOrchestrationReadScope, AuthDiagnosticsReadScope],
      missing: AuthEnvironmentMaintainScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("does not let a settings grant create or remove providers", () =>
    Effect.gen(function* () {
      let handled = false;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled = true;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("registers or removes inference servers only with the provider grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const handler = group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
        Effect.sync(() => {
          handled++;
          return DEFAULT_SERVER_SETTINGS;
        }),
      );
      const rtx = InferenceServerId.make("rtx");
      const register = {
        patch: {
          inferenceServers: {
            [rtx]: { baseUrl: "http://rtx.test:8080/v1", apiKey: "", enabled: true },
          },
        },
      };
      const remove = { patch: { inferenceServers: { [rtx]: null } } };
      const settingsOnly = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.mergeAll(handler, RpcAuthorization.layer([AuthSettingsWriteScope]))),
      );
      for (const payload of [register, remove]) {
        expect(
          yield* settingsOnly[WS_METHODS.serverUpdateSettings](payload).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      }
      expect(handled).toBe(0);
      const providers = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.mergeAll(handler, RpcAuthorization.layer([AuthProvidersManageScope]))),
      );
      yield* providers[WS_METHODS.serverUpdateSettings](register);
      yield* providers[WS_METHODS.serverUpdateSettings](remove);
      expect(handled).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "sets up a local model in one write with the provider grant, and needs settings to make it the default",
    () =>
      Effect.gen(function* () {
        let handled = 0;
        const handler = group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
          Effect.sync(() => {
            handled++;
            return DEFAULT_SERVER_SETTINGS;
          }),
        );
        const ollama = InferenceServerId.make("ollama");
        const instanceId = ProviderInstanceId.make("pi-ollama");
        const setup = {
          patch: {
            inferenceServers: {
              [ollama]: { baseUrl: "http://localhost:11434/v1", apiKey: "", enabled: true },
            },
          },
          providerInstanceMutation: {
            operation: "create" as const,
            instanceId,
            instance: { driver: ProviderDriverKind.make("pi"), inferenceServerId: ollama },
          },
        };
        const asDefault = {
          ...setup,
          patch: {
            ...setup.patch,
            defaultModelSelection: { instanceId, model: "t3-ollama/qwen3" },
          },
        };
        const providers = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(handler, RpcAuthorization.layer([AuthProvidersManageScope])),
          ),
        );
        yield* providers[WS_METHODS.serverUpdateSettings](setup);
        expect(handled).toBe(1);
        expect(
          yield* providers[WS_METHODS.serverUpdateSettings](asDefault).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
        expect(handled).toBe(1);
        const both = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handler,
              RpcAuthorization.layer([AuthProvidersManageScope, AuthSettingsWriteScope]),
            ),
          ),
        );
        yield* both[WS_METHODS.serverUpdateSettings](asDefault);
        expect(handled).toBe(2);
      }).pipe(Effect.scoped),
  );
});

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("denies manual cleanup before the handler without settings permission", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.serverRunStorageCleanup
        > => tag !== WS_METHODS.serverRunStorageCleanup,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.serverRunStorageCleanup, () =>
            Effect.sync(() => {
              handled = true;
              return {
                trigger: "manual" as const,
                startedAt: "2026-10-09T12:00:00.000Z",
                finishedAt: "2026-10-09T12:00:00.000Z",
                entries: [],
                counts: { removed: 0, kept: 0, failed: 0 },
                omittedCount: 0,
                bytesFreed: 0,
              };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    expect(yield* client[WS_METHODS.serverRunStorageCleanup]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthSettingsWriteScope,
    });
    expect(handled).toBe(false);
  }).pipe(Effect.scoped),
);

describe("Security Scan & Scheduled Task gateScript RBAC hardening", () => {
  it("requires filesystem:read for securityScan.run and both source-control:write + filesystem:write for remediations", () => {
    expect(requiredScopeForRpcMethod(SECURITY_SCAN_WS_METHODS.securityScanRun)).toBe(
      AuthFilesystemReadScope,
    );
    expect(clientRpcRequiredScopes(SECURITY_SCAN_WS_METHODS.securityScanRun, undefined)).toEqual([
      AuthFilesystemReadScope,
    ]);
    expect(
      clientRpcRequiredScopes(SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore, undefined),
    ).toEqual([AuthSourceControlWriteScope, AuthFilesystemWriteScope]);
    expect(
      clientRpcRequiredScopes(SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding, undefined),
    ).toEqual([AuthSourceControlWriteScope, AuthFilesystemWriteScope]);
  });

  it("requires terminal:operate in addition to orchestration:operate when scheduledTasks.upsert supplies a gateScript", () => {
    expect(
      clientRpcRequiredScopes(WS_METHODS.scheduledTasksUpsert, {
        name: "Daily digest",
      }),
    ).toEqual([AuthOrchestrationOperateScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.scheduledTasksUpsert, {
        name: "Daily digest",
        gateScript: "   ",
      }),
    ).toEqual([AuthOrchestrationOperateScope]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.scheduledTasksUpsert, {
        name: "Gated digest",
        gateScript: "git status --porcelain | grep -q .",
      }),
    ).toEqual([AuthOrchestrationOperateScope, AuthTerminalOperateScope]);
  });
});

describe("Co-Work & Team Agents RBAC hardening (RFC-001)", () => {
  it("separates cowork read vs query vs host-owner admin scopes and enforces elevated scopes for L4 and guest worktrees", () => {
    for (const readMethod of [
      COWORK_WS_METHODS.coworkListPolicies,
      COWORK_WS_METHODS.coworkListGuestSessions,
      COWORK_WS_METHODS.coworkListEscalations,
    ]) {
      expect(requiredScopeForRpcMethod(readMethod)).toBe(AuthOrchestrationReadScope);
      expect(clientRpcRequiredScopes(readMethod, {})).toEqual([AuthOrchestrationReadScope]);
    }

    expect(requiredScopeForRpcMethod(COWORK_WS_METHODS.coworkQuery)).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(clientRpcRequiredScopes(COWORK_WS_METHODS.coworkQuery, {})).toEqual([
      AuthOrchestrationOperateScope,
    ]);

    for (const hostAdminMethod of [
      COWORK_WS_METHODS.coworkFreezeGuestSession,
      COWORK_WS_METHODS.coworkRevokeGuestSession,
      COWORK_WS_METHODS.coworkResolveEscalation,
    ]) {
      expect(requiredScopeForRpcMethod(hostAdminMethod)).toBe(AuthAccessWriteScope);
      expect(clientRpcRequiredScopes(hostAdminMethod, {})).toEqual([AuthAccessWriteScope]);
    }

    // Policy edits require host-owner access:write + settings:write (+ terminal:operate for L4)
    expect(requiredScopeForRpcMethod(COWORK_WS_METHODS.coworkUpsertPolicy)).toBe(
      AuthAccessWriteScope,
    );
    expect(
      clientRpcRequiredScopes(COWORK_WS_METHODS.coworkUpsertPolicy, { accessTier: "L2" }),
    ).toEqual([AuthAccessWriteScope, AuthSettingsWriteScope]);
    expect(
      clientRpcRequiredScopes(COWORK_WS_METHODS.coworkUpsertPolicy, { accessTier: "L4" }),
    ).toEqual([AuthAccessWriteScope, AuthSettingsWriteScope, AuthTerminalOperateScope]);

    // Guest worktree creation requires host-owner access:write + orchestration:operate + source-control:write (+ terminal:operate for L4)
    expect(requiredScopeForRpcMethod(COWORK_WS_METHODS.coworkCreateGuestSession)).toBe(
      AuthAccessWriteScope,
    );
    expect(
      clientRpcRequiredScopes(COWORK_WS_METHODS.coworkCreateGuestSession, { accessTier: "L3" }),
    ).toEqual([AuthAccessWriteScope, AuthOrchestrationOperateScope, AuthSourceControlWriteScope]);
    expect(
      clientRpcRequiredScopes(COWORK_WS_METHODS.coworkCreateGuestSession, { accessTier: "L4" }),
    ).toEqual([
      AuthAccessWriteScope,
      AuthOrchestrationOperateScope,
      AuthSourceControlWriteScope,
      AuthTerminalOperateScope,
    ]);
  });

  it.effect(
    "rejects non-owner clients without access:write on all cowork admin RPCs and enforces elevated scopes for L4 and guest worktrees in RPC middleware",
    () =>
      Effect.gen(function* () {
        const tested = [
          COWORK_WS_METHODS.coworkUpsertPolicy,
          COWORK_WS_METHODS.coworkCreateGuestSession,
          COWORK_WS_METHODS.coworkFreezeGuestSession,
          COWORK_WS_METHODS.coworkRevokeGuestSession,
          COWORK_WS_METHODS.coworkResolveEscalation,
        ] as const;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
              !(tested as ReadonlyArray<string>).includes(tag),
          ),
        );

        let handled = 0;
        const fakeSession = {
          sessionId: "cws_1",
          projectCwd: "/repo",
          projectName: "Repo",
          ownerKind: "coworker" as const,
          ownerHandle: "@alice",
          delegatedByHandle: "@bob",
          agentId: "claude",
          agentDisplayName: "claude",
          accessTier: "L3" as const,
          worktreeRelPath: ".alstead/guest-worktrees/alice/fix",
          branchName: "cowork/alice/fix",
          status: "active" as const,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:00:00.000Z",
          leaseExpiresAt: null,
        };
        const handlers = Layer.mergeAll(
          group.toLayerHandler(COWORK_WS_METHODS.coworkUpsertPolicy, (input) =>
            Effect.sync(() => {
              handled += 1;
              return {
                projectCwd: input.projectCwd,
                projectName: input.projectName,
                agentHandle: "@demo",
                accessTier: input.accessTier,
                publishedSummary: "",
                allowedHandles: [],
                preferLocalModel: true,
                enforceOutboundScrubber: true,
                dailyQueryCapPerCaller: 0,
                defaultLeaseHours: 24,
                updatedAt: "2026-12-13T10:00:00.000Z",
              };
            }),
          ),
          group.toLayerHandler(COWORK_WS_METHODS.coworkCreateGuestSession, (input) =>
            Effect.sync(() => {
              handled += 1;
              return {
                ...fakeSession,
                projectCwd: input.projectCwd,
                projectName: input.projectName,
                ownerHandle: input.ownerHandle,
                delegatedByHandle: input.delegatedByHandle,
                agentId: input.agentId,
                agentDisplayName: input.agentDisplayName ?? input.agentId,
                accessTier: input.accessTier,
              };
            }),
          ),
          group.toLayerHandler(COWORK_WS_METHODS.coworkFreezeGuestSession, () =>
            Effect.sync(() => {
              handled += 1;
              return { ...fakeSession, status: "frozen" as const };
            }),
          ),
          group.toLayerHandler(COWORK_WS_METHODS.coworkRevokeGuestSession, () =>
            Effect.sync(() => {
              handled += 1;
              return { ...fakeSession, status: "revoked" as const };
            }),
          ),
          group.toLayerHandler(COWORK_WS_METHODS.coworkResolveEscalation, (input) =>
            Effect.sync(() => {
              handled += 1;
              return {
                escalationId: input.escalationId,
                projectCwd: "/repo",
                projectName: "Repo",
                agentHandle: "@demo",
                callerHandle: "@alice",
                question: "q",
                draftAnswer: null,
                resolutionAnswer: input.resolutionAnswer ?? null,
                status: input.status,
                createdAt: "2026-12-13T10:00:00.000Z",
                resolvedAt: "2026-12-13T10:00:00.000Z",
              };
            }),
          ),
        );

        // Non-owner paired client (AuthStandardClientScopes, no access:write) is blocked on ALL 5 admin RPCs
        const standardClient = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(handlers, RpcAuthorization.layer(AuthStandardClientScopes)),
          ),
        );
        expect(
          yield* standardClient[COWORK_WS_METHODS.coworkUpsertPolicy]({
            projectCwd: "/repo",
            projectName: "Repo",
            accessTier: "L3",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        expect(
          yield* standardClient[COWORK_WS_METHODS.coworkCreateGuestSession]({
            projectCwd: "/repo",
            projectName: "Repo",
            ownerHandle: "@alice",
            delegatedByHandle: "@bob",
            agentId: "claude",
            slug: "fix",
            accessTier: "L3",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        expect(
          yield* standardClient[COWORK_WS_METHODS.coworkFreezeGuestSession]({
            sessionId: "cws_1",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        expect(
          yield* standardClient[COWORK_WS_METHODS.coworkRevokeGuestSession]({
            sessionId: "cws_1",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        expect(
          yield* standardClient[COWORK_WS_METHODS.coworkResolveEscalation]({
            escalationId: "esc_1",
            status: "answered",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });

        // Host-owner scopes still require elevated terminal:operate / source-control:write checks
        const adminSettingsOnlyClient = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handlers,
              RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* adminSettingsOnlyClient[COWORK_WS_METHODS.coworkUpsertPolicy]({
            projectCwd: "/repo",
            projectName: "Repo",
            accessTier: "L4",
            confirmFullAccess: true,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthTerminalOperateScope });

        const adminOperateOnlyClient = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handlers,
              RpcAuthorization.layer([AuthAccessWriteScope, AuthOrchestrationOperateScope]),
            ),
          ),
        );
        expect(
          yield* adminOperateOnlyClient[COWORK_WS_METHODS.coworkCreateGuestSession]({
            projectCwd: "/repo",
            projectName: "Repo",
            ownerHandle: "@alice",
            delegatedByHandle: "@bob",
            agentId: "claude",
            slug: "fix",
            accessTier: "L3",
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthSourceControlWriteScope });

        const adminL3Client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              handlers,
              RpcAuthorization.layer([
                AuthAccessWriteScope,
                AuthOrchestrationOperateScope,
                AuthSourceControlWriteScope,
              ]),
            ),
          ),
        );
        expect(
          yield* adminL3Client[COWORK_WS_METHODS.coworkCreateGuestSession]({
            projectCwd: "/repo",
            projectName: "Repo",
            ownerHandle: "@alice",
            delegatedByHandle: "@bob",
            agentId: "claude",
            slug: "fix",
            accessTier: "L4",
            confirmFullAccess: true,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthTerminalOperateScope });

        expect(handled).toBe(0);
      }).pipe(Effect.scoped),
  );
});
