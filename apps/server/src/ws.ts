import { OrchestrationDispatchCommandError } from "@alstead/contracts";
import { redactEndpointUrlCredentials } from "@alstead/shared/observability";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "./rpcInitialItems.ts";
import { subscribeChatGptHandoff } from "./provider/CodexChatGptHandoff.ts";
import { subscribeCodexAuthCallback } from "./provider/CodexAuthCallback.ts";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  AcpRegistryOperationError,
  CommandId,
  authScopeResponse,
  AuthAccessStreamError,
  type AuthAccessStreamEvent,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  type ScheduledTaskListResult,
  AuthSessionId,
  ClientSurface,
  type DiscoveredLocalServerList,
  type EditorId,
  type FileManagerRevealKind,
  type OrchestrationClientOrigin,
  type GitActionProgressEvent,
  GitCommandError,
  GitManagerError,
  type GitManagerServiceError,
  type VcsCreateRefInput,
  type VcsCreateWorktreeInput,
  type VcsPullInput,
  type VcsRemoveWorktreeInput,
  type VcsSwitchRefInput,
  type MessageId,
  type AcpRegistryImportSessionInput,
  type AcpRegistryDeleteSessionInput,
  type AcpRegistryDisableProviderInput,
  type AcpRegistryListProvidersInput,
  type AcpRegistryListSessionsInput,
  type AcpRegistrySetProviderInput,
  OrchestrationGetFullThreadDiffError,
  OrchestrationSearchThreadsError,
  OrchestrationV2SearchThreadError,
  OrchestrationGetTurnDiffError,
  ORCHESTRATION_V2_WS_METHODS,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type ProjectEntriesFailure,
  type ProjectFileFailure,
  type ProjectFileOperation,
  type ProjectMutation,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectMutationError,
  ProviderUploadFeedbackError,
  ProviderSetupError,
  RelayClientInstallFailedError,
  type RelayClientInstallProgressEvent,
  type ServerSelfUpdateError,
  type ServerSelfUpdateProgressEvent,
  type ServerConfig as ClientServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  ChatAttachmentId,
  PersistChatAttachmentsError,
  RpcClientId,
  EnvironmentAuthorizationError,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  ThreadId,
  type TerminalAttachStreamEvent,
  TerminalCwdStatError,
  type TerminalError,
  type TerminalEvent,
  type TerminalMetadataStreamEvent,
  TerminalWriteError,
  type PullRequestRef,
  APP_STUDIO_WS_METHODS,
  AppStudioError,
  COMPARE_WS_METHODS,
  CompareModelsError,
  ComputeClusterError,
  COWORK_WS_METHODS,
  CoworkError,
  HALO_WS_METHODS,
  HaloError,
  MEMORY_HUB_WS_METHODS,
  MemoryHubError,
  MORNING_BRIEF_WS_METHODS,
  MorningBriefError,
  PERSISTENT_WS_METHODS,
  PersistentModeError,
  SECURITY_SCAN_WS_METHODS,
  SecurityScanError,
  SWARM_WS_METHODS,
  SwarmError,
  TASK_ROUTING_WS_METHODS,
  WS_METHODS,
  WsCoreRpcGroup,
  WsTaskRoutingRpcGroup,
  WsWorkshopRpcGroup,
  WsWorkspaceRpcGroup,
} from "@alstead/contracts";
import { resolveServerBackgroundActivitySettings } from "@alstead/shared/backgroundActivitySettings";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "./config.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import { normalizeHandle } from "@alstead/shared/agentAttribution";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as IdAllocator from "@alstead/provider-core/server/IdAllocator";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as AgentBoard from "./agentBoard/AgentBoardService.ts";
import * as AlsteadBoardSync from "./alsteadBoardSync/AlsteadBoardSync.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import {
  archivedShellStreamItemFromThreadShell,
  buildActiveShellSnapshot,
  coalesceShellApplicationEvents,
  coalesceStoredThreadEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  loadShellSnapshotParts,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  shellStreamItemsFromResumeSnapshot,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./orchestration-v2/ShellStream.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./orchestration-v2/ProjectionStore.ts";
import { bufferLiveStream } from "./orchestration-v2/LiveStreamBudget.ts";
import { coalesceThreadLiveStream } from "./orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "./orchestration-v2/ThreadStream.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./orchestration-v2/threadHistoryPaging.ts";
import {
  projectDomainEventForWire,
  projectThreadProjectionForWire,
} from "./orchestration-v2/WireProjection.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import { userFacingDispatchErrorMessage } from "./orchestration-v2/UserFacingErrors.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as AcpRegistrySupport from "@alstead/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@alstead/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderLatestVersions from "@alstead/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import { makeProviderInstallation } from "./provider/providerInstallation.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { withTerminalOutputWindow } from "./terminal/OutputProtocol.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as DeviceService from "./device/DeviceService.ts";
import { remoteSshDeviceHosts } from "./device/localSshDeviceHost.ts";
import * as PreviewManager from "./preview/Manager.ts";
import { issueAssetUrl } from "./assets/AssetAccess.ts";
import { attachmentRelativePath, createDeterministicAttachmentId } from "./attachmentStore.ts";
import { parseBase64DataUrl } from "./imageMime.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "./assets/AttachmentUpload.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import { readWorkflowScript } from "./orchestration-v2/workflowScriptQuery.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { refreshPushedPullRequests } from "./git/refreshPushedPullRequests.ts";
import { linkCreatedPullRequest } from "./git/linkCreatedPullRequest.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import { projectMutationOperation } from "./project/ProjectMutation.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { requiredScopeForDeviceList, rpcAuthorizationError } from "./auth/RpcAuthorization.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ComputerHardware from "./resourceTelemetry/ComputerHardware.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as LanModelSync from "./localModels/LanModelSync.ts";
import * as LocalModels from "./localModels/LocalModels.ts";
import * as CoworkService from "./cowork/CoworkService.ts";
import * as HaloService from "./halo/HaloService.ts";
import * as MorningBriefService from "./morningBrief/MorningBriefService.ts";
import * as OvernightLauncher from "./persistent/OvernightLauncher.ts";
import * as PersistentModeService from "./persistent/PersistentModeService.ts";
import * as AppStudioStore from "./htmlRender/AppStudioStore.ts";
import * as CompareSessionService from "./swarm/CompareSessionService.ts";
import * as SwarmService from "./swarm/SwarmService.ts";
import * as MemoryHubService from "./memory/MemoryHubService.ts";
import * as OutboundConsentGate from "./memory/OutboundConsentGate.ts";
import * as SecurityScanService from "./security/SecurityScanService.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import { listLinkedPullRequestThreads } from "./pullRequest/linkedThreads.ts";
import { pullRequestSyncKey } from "./pullRequest/pullRequestSyncKey.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "./auth/http.ts";
import * as RelayClient from "@alstead/shared/relayClient";
import {
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
} from "@alstead/shared/usageLimits";
import { collectLocalUsageModels } from "@alstead/shared/usageMerge";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as InferenceDiscovery from "./inference/InferenceDiscovery.ts";
import * as InferenceGateway from "./inference/InferenceGateway.ts";
import * as InferenceModelPull from "./inference/InferenceModelPull.ts";
import * as InferenceImageChecks from "./inference/InferenceImageChecks.ts";
import * as InferenceServerRegistry from "./inference/InferenceServerRegistry.ts";
import * as InferenceStops from "./inference/InferenceStops.ts";
import * as LocalComputeTelemetry from "./inference/LocalComputeTelemetry.ts";
import * as NodeCapacityService from "./inference/NodeCapacityService.ts";
import * as TaskModelRouter from "./inference/TaskModelRouter.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as InferenceRequests from "./persistence/InferenceRequests.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);
const isProviderUploadFeedbackError = Schema.is(ProviderUploadFeedbackError);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

export function createGuestGuardedVcsAndProjectHandlers<
  TProjectResult,
  TProjectErr extends { readonly _tag: string; readonly message: string },
  TPullResult,
  TCreateWorktreeResult,
  TRemoveWorktreeResult,
  TCreateRefResult,
  TSwitchRefResult,
  TVcsErr,
>(deps: {
  readonly assertGuestAccess: (input: {
    readonly cwd?: string | undefined;
    readonly branchName?: string | undefined;
    readonly operation: "read" | "write";
  }) => Effect.Effect<void, CoworkError>;
  readonly getExistingProjectRoot: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<string>, never>;
  readonly executeProjectMutation: (
    mutation: ProjectMutation,
  ) => Effect.Effect<TProjectResult, TProjectErr>;
  readonly pullCurrentBranch: (cwd: string) => Effect.Effect<TPullResult, TVcsErr>;
  readonly createWorktree: (
    input: VcsCreateWorktreeInput,
  ) => Effect.Effect<TCreateWorktreeResult, TVcsErr>;
  readonly removeWorktree: (
    input: VcsRemoveWorktreeInput,
  ) => Effect.Effect<TRemoveWorktreeResult, TVcsErr>;
  readonly createRef: (input: VcsCreateRefInput) => Effect.Effect<TCreateRefResult, TVcsErr>;
  readonly switchRef: (input: VcsSwitchRefInput) => Effect.Effect<TSwitchRefResult, TVcsErr>;
  readonly refreshGitStatus: (cwd: string) => Effect.Effect<void, never>;
}) {
  return {
    projectsMutate: (mutation: ProjectMutation) =>
      Effect.gen(function* () {
        if ("workspaceRoot" in mutation && mutation.workspaceRoot) {
          yield* deps.assertGuestAccess({ cwd: mutation.workspaceRoot, operation: "write" });
        }
        const existingRoot = yield* deps.getExistingProjectRoot(mutation.projectId);
        if (Option.isSome(existingRoot)) {
          yield* deps.assertGuestAccess({ cwd: existingRoot.value, operation: "write" });
        }
        return yield* deps.executeProjectMutation(mutation);
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectMutationError({
              commandId: mutation.commandId,
              message:
                cause._tag === "ProjectNotEmptyError" || cause._tag === "CoworkError"
                  ? cause.message
                  : "Failed to mutate project.",
              cause,
            }),
        ),
      ),
    vcsPull: (input: VcsPullInput) =>
      deps.assertGuestAccess({ cwd: input.cwd, operation: "write" }).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "vcs.pull",
              command: "git pull",
              cwd: input.cwd,
              detail: cause.message,
              cause,
            }),
        ),
        Effect.andThen(deps.pullCurrentBranch(input.cwd)),
        Effect.matchCauseEffect({
          onFailure: (cause) => Effect.failCause(cause),
          onSuccess: (result) =>
            deps.refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
        }),
      ),
    vcsCreateWorktree: (input: VcsCreateWorktreeInput) =>
      deps
        .assertGuestAccess({
          cwd: input.cwd,
          branchName: input.newRefName ?? input.refName,
          operation: "write",
        })
        .pipe(
          Effect.andThen(
            input.baseRefName
              ? deps.assertGuestAccess({ branchName: input.baseRefName, operation: "write" })
              : Effect.void,
          ),
          Effect.andThen(
            input.path
              ? deps.assertGuestAccess({ cwd: input.path, operation: "write" })
              : Effect.void,
          ),
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "vcs.createWorktree",
                command: "git worktree add",
                cwd: input.cwd,
                detail: cause.message,
                cause,
              }),
          ),
          Effect.andThen(deps.createWorktree(input)),
          Effect.tap(() => deps.refreshGitStatus(input.cwd)),
        ),
    vcsRemoveWorktree: (input: VcsRemoveWorktreeInput) =>
      deps.assertGuestAccess({ cwd: input.path, operation: "write" }).pipe(
        Effect.andThen(deps.assertGuestAccess({ cwd: input.cwd, operation: "write" })),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "vcs.removeWorktree",
              command: "git worktree remove",
              cwd: input.cwd,
              detail: cause.message,
              cause,
            }),
        ),
        Effect.andThen(deps.removeWorktree(input)),
        Effect.tap(() => deps.refreshGitStatus(input.cwd)),
      ),
    vcsCreateRef: (input: VcsCreateRefInput) =>
      deps
        .assertGuestAccess({
          cwd: input.cwd,
          branchName: input.refName,
          operation: "write",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "vcs.createRef",
                command: "git branch",
                cwd: input.cwd,
                detail: cause.message,
                cause,
              }),
          ),
          Effect.andThen(deps.createRef(input)),
          Effect.tap(() => deps.refreshGitStatus(input.cwd)),
        ),
    vcsSwitchRef: (input: VcsSwitchRefInput) =>
      deps
        .assertGuestAccess({
          cwd: input.cwd,
          branchName: input.refName,
          operation: "write",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "vcs.switchRef",
                command: "git checkout",
                cwd: input.cwd,
                detail: cause.message,
                cause,
              }),
          ),
          Effect.andThen(deps.switchRef(input)),
          Effect.tap(() => deps.refreshGitStatus(input.cwd)),
        ),
  };
}

export const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

// The config fields that follow from which editors are installed.
const resolveEditorConfig = <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const fileManagerRevealKind = availableEditors.includes("file-manager")
      ? yield* revealKind
      : undefined;
    return {
      availableEditors,
      ...(fileManagerRevealKind === undefined
        ? {}
        : {
            shellRevealInFileManager: true,
            shellRevealInFileManagerKind: fileManagerRevealKind,
          }),
    };
  });

/**
 * Live config updates that follow a snapshot of `config`. A busy host can
 * outlast the snapshot's discovery timeouts, which send no editors, or no
 * reveal kind for the file manager. The scan keeps running, so once it lands
 * this resends the config: clients replace theirs on any snapshot. The resent
 * config is folded from the live updates already sent, so it cannot roll back
 * a change that landed while the scan ran.
 */
export const withLateEditorConfig = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
) => {
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: the reveal-kind probe is not shared, so
    // a timeout here would cancel a probe that outlasts it every time.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  return Stream.merge(liveUpdates, lateEditorConfig).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "keybindingsUpdated":
            return [{ ...current, ...event.payload }, [event]];
          case "providerStatuses":
            return [
              {
                ...current,
                providers: event.payload.providers,
                ...(event.payload.inferenceServers === undefined
                  ? {}
                  : { inferenceServers: event.payload.inferenceServers }),
              },
              [event],
            ];
          case "settingsUpdated":
            return [{ ...current, settings: event.payload.settings }, [event]];
          // Themes and usage-limit sources never ride in a snapshot; clients
          // carry their projected values across one.
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

const persistChatAttachments = Effect.fn("ws.assets.persistChatAttachments")(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<{
    readonly type: "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly dataUrl: string;
  }>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    input.attachments.map((attachment, index) => ({ attachment, index })),
    Effect.fn("ws.assets.persistChatAttachment")(function* ({ attachment, index }) {
      const parsed = parseBase64DataUrl(attachment.dataUrl);
      if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} has an invalid image payload.`,
        });
      }
      const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
        Effect.mapError(
          (cause) =>
            new PersistChatAttachmentsError({
              message: `Attachment ${attachment.name} is not valid base64.`,
              cause,
            }),
        ),
      );
      if (bytes.byteLength !== attachment.sizeBytes) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} size does not match its payload.`,
        });
      }
      const rawId = createDeterministicAttachmentId(input.threadId, `${input.messageId}:${index}`);
      if (rawId === null) {
        return yield* new PersistChatAttachmentsError({
          message: "Could not allocate an attachment identifier.",
        });
      }
      const persisted = {
        type: "image" as const,
        id: ChatAttachmentId.make(rawId),
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      yield* fileSystem
        .writeFile(path.join(config.attachmentsDir, attachmentRelativePath(persisted)!), bytes)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Could not persist attachment ${attachment.name}.`,
                cause,
              }),
          ),
        );
      return persisted;
    }),
    { concurrency: 2 },
  );
});

function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
} {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return {
        failure: "workspace_root_not_found",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootCreateFailedError":
      return {
        failure: "workspace_root_create_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootStatFailedError":
      return {
        failure: "workspace_root_stat_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
        detail: error.phase,
      };
    case "WorkspaceRootNotDirectoryError":
      return {
        failure: "workspace_root_not_directory",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "directory_list_failed",
        ...(error.cwd !== undefined ? { normalizedCwd: error.cwd } : {}),
        detail: error.message,
      };
    case "WorkspaceSearchIndexCreateFailed":
      return {
        failure: "search_index_create_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    case "WorkspaceSearchIndexScanTimedOut":
      return {
        failure: "search_index_scan_timed_out",
        normalizedCwd: error.cwd,
        timeout: error.timeout,
      };
    case "WorkspaceSearchIndexSearchFailed":
      return {
        failure: "search_index_search_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return { failure: "read_directory_failed", parentPath: error.parentPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspacePaths.WorkspacePathOutsideRootError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

const TERMINAL_ATTACH_STREAM_BUFFER_SIZE = 256;

export const makeBoundedTerminalStream = <A, E>(
  subscribe: (listener: (event: A) => Effect.Effect<void>) => Effect.Effect<() => void, E>,
  bufferSize: number = TERMINAL_ATTACH_STREAM_BUFFER_SIZE,
): Stream.Stream<A, E> =>
  Stream.callback<A, E>(
    (queue) =>
      Effect.acquireRelease(
        subscribe((event) => Queue.offer(queue, event)),
        (unsubscribe) => Effect.sync(unsubscribe),
      ).pipe(Effect.catchCause((cause) => Queue.failCause(queue, cause))),
    { bufferSize, strategy: "sliding" },
  );

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
const ServerWsCoreRpcGroup = WsCoreRpcGroup.middleware(RpcInstrumentation);
export const ServerWsWorkspaceRpcGroup = WsWorkspaceRpcGroup.middleware(RpcInstrumentation);
export const ServerWsWorkshopRpcGroup = WsWorkshopRpcGroup.middleware(RpcInstrumentation);
const ServerWsRpcGroup = ServerWsCoreRpcGroup.merge(
  ServerWsWorkspaceRpcGroup,
  ServerWsWorkshopRpcGroup,
  WsTaskRoutingRpcGroup,
);
// When a resuming client's cursor is more than this many events behind the
// current head, skip the per-event catch-up replay and send a fresh shell
// snapshot instead. Replaying each intervening event costs a shell refetch;
// past this gap a single O(active-threads) snapshot is cheaper and bounded.
// Matches the event store's default page size (DEFAULT_READ_FROM_SEQUENCE_LIMIT).
const SHELL_RESUME_MAX_GAP = 1_000;
// Row count alone does not bound replay memory: a few events with large tool
// payloads can decode to gigabytes. Before replaying, sum the serialized
// payload bytes of the range in SQL and reset with a snapshot past this budget.
const ORCHESTRATION_REPLAY_PAYLOAD_BUDGET_BYTES = 8 * 1024 * 1024;

function toAuthAccessStreamEvent(
  change: PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: { ...change.pairingLink, ...authScopeResponse(change.pairingLink.scopes) },
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          ...authScopeResponse(change.clientSession.scopes),
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const isClientSurface = Schema.is(ClientSurface);
const MAX_CLIENT_APP_VERSION_LENGTH = 64;

export function hasCompatibleOrchestrationProtocol(url: URL): boolean {
  return (
    url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
    String(ORCHESTRATION_PROTOCOL_VERSION)
  );
}

export function shouldUseBoundedThreadSnapshot(input: {
  readonly acceptBoundedSnapshot?: boolean;
}): boolean {
  return input.acceptBoundedSnapshot === true;
}

// Optional client identity announced on the /ws upgrade URL next to wsTicket.
// Lenient by design: absent or malformed values degrade to {} so a connection
// never fails over attribution metadata.
function readClientConnectionOrigin(
  request: HttpServerRequest.HttpServerRequest,
): OrchestrationClientOrigin {
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url)) {
    return {};
  }
  const surface = url.value.searchParams.get("clientSurface");
  const appVersion = url.value.searchParams.get("clientAppVersion")?.trim() ?? "";
  return {
    ...(isClientSurface(surface) ? { surface } : {}),
    ...(appVersion !== "" && appVersion.length <= MAX_CLIENT_APP_VERSION_LENGTH
      ? { appVersion }
      : {}),
  };
}

const canReplayPersistedRange = Effect.fnUntraced(function* (
  afterSequence: number,
  headSequence: number,
  maxGap: number,
) {
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

  const replayGap = headSequence - afterSequence;
  if (replayGap < 0 || replayGap > maxGap) {
    return false;
  }
  const stats = yield* applicationEvents.getReplayStats({
    afterSequence,
    throughSequence: headSequence,
  });
  if (stats.rawPayloadBytes > ORCHESTRATION_REPLAY_PAYLOAD_BUDGET_BYTES) {
    yield* Effect.logDebug("orchestration replay replaced by snapshot", {
      afterSequence,
      headSequence,
      replayGap,
      eventCount: stats.eventCount,
      payloadBytes: stats.rawPayloadBytes,
      payloadBudgetBytes: ORCHESTRATION_REPLAY_PAYLOAD_BUDGET_BYTES,
    });
    return false;
  }
  return true;
});

const enrichProjectShells = Effect.fn("ws.orchestrationV2.enrichProjectShells")(
  (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.flatMap(ProjectEnrichmentService.ProjectEnrichmentService, (projectEnrichment) =>
      Effect.forEach(
        projects,
        (project) =>
          // Non-blocking: emit with cached identity (or null) and schedule
          // background resolution. subscribeChanges is attached before
          // loadSnapshot, so later identity completions push refreshed
          // shells for multi-env grouping without blocking the initial
          // snapshot or completion marker on slow git probes.
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              project: {
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              },
              repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
            })),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((enriched) => ({
          projects: enriched.map((entry) => entry.project),
          resolvedRepositoryIdentityRoots: enriched
            .filter((entry) => entry.repositoryIdentityResolved)
            .map((entry) => entry.project.workspaceRoot),
        })),
      ),
    ),
);

export const subscribeOrchestrationV2Thread = Effect.fn("ws.orchestrationV2.subscribeThread")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly afterSequence?: number;
    readonly requestCompletionMarker?: boolean;
    readonly acceptBoundedSnapshot?: boolean;
    readonly acceptCompactTurnItems?: boolean;
  }) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
    });
    yield* threadManagement.ensureLegacyTranscript(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetThreadProjectionError({
            threadId: input.threadId,
            message: `Failed to hydrate migrated thread ${input.threadId}`,
            cause,
          }),
      ),
    );

    const eventStreamFrom = (afterSequence: number) =>
      threadManagement
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
        })
        .pipe(
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          coalesceThreadLiveStream,
          Stream.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while streaming orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
      applicationEvents
        .readAgentEvents({
          threadId: input.threadId,
          afterSequence,
          throughSequence,
          limit: THREAD_RESUME_MAX_REPLAY_EVENTS + 1,
        })
        .pipe(
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while replaying orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    const completionMarker =
      input.requestCompletionMarker === true
        ? Stream.make({ kind: "synchronized" as const })
        : Stream.empty;

    const snapshotThenLive = Effect.fn("ws.orchestrationV2.threadSnapshotThenLive")(function* () {
      const useBoundedSnapshot = shouldUseBoundedThreadSnapshot(input);
      const snapshot = yield* (
        useBoundedSnapshot
          ? threadManagement.getThreadSnapshotWindow(input.threadId, {
              rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
              userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
            })
          : threadManagement.getThreadSnapshot(input.threadId)
      ).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: `Failed to load orchestration V2 thread ${input.threadId}`,
              cause,
            }),
        ),
      );
      const { snapshotSequence } = snapshot;
      const snapshotItem = useBoundedSnapshot
        ? buildBoundedThreadStreamSnapshot({
            ...snapshot,
            compactTurnItems: input.acceptCompactTurnItems === true,
          })
        : {
            kind: "snapshot" as const,
            snapshotSequence,
            projection: projectThreadProjectionForWire(snapshot.projection),
          };
      return Stream.concat(
        Stream.concat(rpcInitialItems([snapshotItem]), completionMarker),
        eventStreamFrom(snapshotSequence),
      );
    });

    // When the client already holds the projection (cached, or loaded over
    // HTTP) it passes that snapshot's sequence, and we resume by replaying
    // persisted events after it instead of re-sending the (potentially
    // multi-KB) snapshot frame over the socket. The event sink subscribes
    // to live events before reading the persisted tail, so no event
    // published during the replay window is lost; overlapping events are
    // deduped by sequence on the client.
    if (input.afterSequence !== undefined) {
      const highWater = yield* applicationEvents.latestAgentSequence(input.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
              cause,
            }),
        ),
      );
      if (input.afterSequence > highWater) {
        return yield* snapshotThenLive();
      }
      const stats = yield* applicationEvents
        .getAgentReplayStats({
          threadId: input.threadId,
          afterSequence: input.afterSequence,
          throughSequence: highWater,
          maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to measure orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
      // Bound stored JSON before decoding, then check projected event
      // size separately. Neither byte count is a bound on process memory.
      if (
        stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
        !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
      ) {
        return yield* snapshotThenLive();
      }
      if (stats.hasCreateEvent) {
        const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to locate recreated orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );
        // A retained creation can belong to a thread already deleted.
        // Only replace its bounded replay when a snapshot can exist.
        if (shell !== null) return yield* snapshotThenLive();
      }
      const replay = yield* loadReplayThrough(input.afterSequence, highWater);
      const plan = decideThreadResume({
        afterSequence: input.afterSequence,
        highWater,
        replayEventCount: replay.length,
        replayEncodedBytes: threadReplayEncodedBytes(replay),
      });
      if (plan.mode === "snapshot") {
        return yield* snapshotThenLive();
      }
      return Stream.concat(
        Stream.concat(rpcInitialItems(replay), completionMarker),
        eventStreamFrom(highWater),
      );
    }

    return yield* snapshotThenLive();
  },
);

export const subscribeOrchestrationV2Shell = Effect.fn("ws.orchestrationV2.subscribeShell")(
  function* (input: {
    readonly afterSequence?: number;
    readonly requestCompletionMarker?: boolean;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;

    const enrichmentChanges = yield* projectEnrichment.subscribeChanges;
    const loadProjectMetadataSnapshot = Effect.fn("ws.orchestrationV2.loadProjectMetadataSnapshot")(
      function* (snapshotSequence: number) {
        const enriched = yield* enrichProjectShells(yield* projects.listShells());
        return {
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: enriched.projects,
            threads: [],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
        };
      },
    );
    const loadSnapshot = Effect.fn("ws.orchestrationV2.loadShellSnapshot")(function* () {
      const base = buildActiveShellSnapshot(
        yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot({ location: "active" }),
          listProjects: projects.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
        }),
      );
      const enriched = yield* enrichProjectShells(base.projects);
      return {
        snapshot: { ...base, projects: enriched.projects } as OrchestrationV2ShellSnapshot,
        resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
      };
    });
    const projectItem = Effect.fn("ws.orchestrationV2.projectShellItem")(function* (
      stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
    ) {
      if (stored.type === "project.deleted") {
        return {
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        };
      }
      const project = yield* projectService.getShell(stored.aggregateId);
      return Option.match(project, {
        onNone: () => ({
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        }),
        onSome: (value) => ({
          kind: "project.updated" as const,
          sequence: stored.sequence,
          project: value,
        }),
      });
    });

    // Coalescing makes each per-thread shell read represent every event
    // for that thread in the current window; reading only the affected
    // threads keeps the cost of a busy stream independent of how many
    // threads exist overall.
    const projectShellItems = Effect.fn("ws.orchestrationV2.projectShellItems")(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      return yield* Effect.forEach(
        coalesceShellApplicationEvents(events),
        (stored) =>
          Effect.gen(function* () {
            if ("aggregateKind" in stored) {
              return yield* projectItem(stored);
            }
            const shell = yield* threadManagement.getThreadShell(stored.event.threadId);
            return shellStreamItemFromThreadShell({ stored, shell });
          }),
        { concurrency: 8 },
      );
    });

    const toShellStream = <E, R>(stream: Stream.Stream<ShellApplicationEvent, E, R>) =>
      stream.pipe(
        Stream.groupedWithin(512, Duration.millis(50)),
        Stream.mapEffect((events) => projectShellItems(Array.from(events))),
        Stream.flatMap(Stream.fromIterable),
        skipUnchangedThreadShells,
      );

    const liveFrom = (afterSequence: number) =>
      bufferLiveStream(
        toShellStream(
          applicationEvents.streamProjectedApplicationEvents({
            afterSequence,
            project: toShellApplicationEvent,
          }),
        ),
      );

    const enrichmentRefreshes = Stream.fromSubscription(enrichmentChanges).pipe(
      Stream.filter((change) => change.repositoryIdentityResolved),
      Stream.groupedWithin(64, Duration.millis(25)),
      // Build the refresh from the identities the changes carry. Re-enriching
      // every project here re-requested each expired root, whose resolution
      // published again, so one expiry kept every subscriber reloading every
      // project's metadata once a minute.
      Stream.mapEffect((changes) =>
        Effect.gen(function* () {
          const identities = new Map(
            Array.from(changes, (change) => [
              change.workspaceRoot,
              change.enrichment.repositoryIdentity,
            ]),
          );
          const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
          const changedProjects = (yield* projects.listShells()).flatMap((project) =>
            identities.has(project.workspaceRoot)
              ? [{ ...project, repositoryIdentity: identities.get(project.workspaceRoot) ?? null }]
              : [],
          );
          return shellStreamItemFromEnrichmentRefresh({
            snapshot: {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projects: changedProjects,
              threads: [],
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot,
            changes: Array.from(changes),
          });
        }),
      ),
    );

    // Always attach the enrichment subscription before the first load so
    // completions that race HTTP snapshot fetch still push a refresh.
    // When the client already holds a shell snapshot (cached, or loaded
    // over HTTP) it passes that snapshot's sequence. We still emit one
    // compact metadata refresh up front: getAvailable may have been cold on the
    // HTTP path (null identity), and enrichment PubSub events published
    // before this subscribe attached are dropped. Rehydrating here fills
    // repositoryIdentity for cross-environment project grouping even on
    // afterSequence resumes. Application events after the sequence still
    // stream as deltas; overlapping events are deduped by sequence on the
    // client.
    //
    // After the unmarked authoritative frame, emit a same-sequence
    // metadata-only frame for roots that already resolved successfully
    // (including cached null). Cold/failed roots stay unmarked and use
    // the PubSub enrichment path when they complete later.
    const completionMarker =
      input.requestCompletionMarker === true
        ? Stream.make({ kind: "synchronized" as const })
        : Stream.empty;
    const initialSnapshotItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromInitialSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const initialEnrichmentItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromResumeSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    // Initial unmarked (+ optional same-load marked) always drains first.
    // Enrichment merges only with the post-prefix tail so a ready marked
    // refresh cannot interleave before the authoritative initial frame.
    const completionThenLive = (afterSequence: number) =>
      Stream.concat(completionMarker, liveFrom(afterSequence));

    const stream = yield* Effect.gen(function* () {
      if (input.afterSequence === undefined) {
        const loaded = yield* loadSnapshot();
        return composeShellStreamWithEnrichment({
          initial: initialSnapshotItems(loaded),
          tail: completionThenLive(loaded.snapshot.snapshotSequence),
          enrichment: enrichmentRefreshes,
        });
      }

      const highWater = yield* applicationEvents.latestApplicationSequence;
      if (!(yield* canReplayPersistedRange(input.afterSequence, highWater, SHELL_RESUME_MAX_GAP))) {
        const loaded = yield* loadSnapshot();
        return composeShellStreamWithEnrichment({
          initial: initialSnapshotItems(loaded),
          tail: completionThenLive(loaded.snapshot.snapshotSequence),
          enrichment: enrichmentRefreshes,
        });
      }

      const loaded = yield* loadProjectMetadataSnapshot(highWater);
      const replay = toShellStream(
        applicationEvents.readApplicationEvents({
          afterSequence: input.afterSequence,
          throughSequence: highWater,
        }),
      );
      return composeShellStreamWithEnrichment({
        initial: initialEnrichmentItems(loaded),
        tail: Stream.concat(Stream.concat(replay, completionMarker), liveFrom(highWater)),
        enrichment: enrichmentRefreshes,
      });
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed to prepare the application shell stream",
            cause,
          }),
      ),
    );

    return stream.pipe(
      dedupeShellEnrichment,
      Stream.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed while streaming the application shell",
            cause,
          }),
      ),
    );
  },
);

export const layerWsRpc = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  clientOrigin: OrchestrationClientOrigin,
  previewAutomationBroker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  serverBrowser: ServerBrowser.ServerBrowser["Service"],
) =>
  // One closure builds every handler, as two objects: see the note on the groups in contracts.
  Layer.unwrap(
    Effect.gen(function* () {
      const currentSessionId = currentSession.sessionId;
      const sql = yield* SqlClient.SqlClient;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const baseIntakeContext = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | ThreadLaunchService.ThreadLaunchService
        | FileSystem.FileSystem
        | ServerConfig.ServerConfig
        | ServerSettings.ServerSettingsService
      >();
      const intakeMemoryHubOption = yield* Effect.serviceOption(MemoryHubService.MemoryHubService);
      const intakeConsentGateOption = yield* Effect.serviceOption(
        OutboundConsentGate.OutboundConsentGate,
      );
      const intakeContextWithMemory = Option.isSome(intakeMemoryHubOption)
        ? Context.add(
            baseIntakeContext,
            MemoryHubService.MemoryHubService,
            intakeMemoryHubOption.value,
          )
        : baseIntakeContext;
      const intakeContext = Option.isSome(intakeConsentGateOption)
        ? Context.add(
            intakeContextWithMemory,
            OutboundConsentGate.OutboundConsentGate,
            intakeConsentGateOption.value,
          )
        : intakeContextWithMemory;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const projectService = yield* ProjectService.ProjectService;
      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const threadSearch = yield* ThreadSearch.ThreadSearch;

      const providerSessionsV2 = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const mcpAppRequests = yield* McpAppRequests.McpAppRequests;
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const providerSessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
      const secretRequests = yield* SecretRequests.SecretRequests;
      const pullRequests = yield* PullRequestService.PullRequestService;
      const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
      const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      const deviceService = yield* DeviceService.DeviceService;
      const deviceHostContext =
        yield* Effect.context<Effect.Services<ReturnType<typeof remoteSshDeviceHosts>>>();
      const orchestrationEngine = yield* Orchestrator.OrchestratorV2;
      const crypto = yield* Crypto.Crypto;
      const serverCommandId = (tag: string) =>
        crypto.randomUUIDv4.pipe(
          Effect.orDie,
          Effect.map((id) => CommandId.make(`server:${tag}:${id}`)),
        );
      const resolvePullRequestSyncKey = (reference: PullRequestRef) =>
        reference.host !== undefined && reference.repository.includes("/")
          ? Effect.succeed(pullRequestSyncKey(reference))
          : projectService.getShell(reference.projectId).pipe(
              Effect.map((project) =>
                pullRequestSyncKey(reference, Option.getOrUndefined(project)?.repositoryIdentity),
              ),
              Effect.orElseSucceed(() => null),
            );
      const usage = yield* UsageService.UsageService;
      const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
      const inferenceServers = yield* InferenceServerRegistry.InferenceServerRegistry;
      const inferenceStops = yield* InferenceStops.InferenceStops;
      const inferenceRequests = yield* InferenceRequests.InferenceRequestLog;
      const inferenceImageChecks = yield* InferenceImageChecks.InferenceImageChecks;
      const inferenceDiscovery = yield* InferenceDiscovery.InferenceDiscovery;
      const inferenceModelPull = yield* InferenceModelPull.InferenceModelPull;
      const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
      const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const repositoryIdentityResolver =
        yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const agentSessionScanner = yield* AgentSessionScanner.AgentSessionScanner;
      const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
      const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const keybindings = yield* Keybindings.Keybindings;
      const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const remoteOpenTargets = yield* RemoteOpenTargets.RemoteOpenTargets;
      const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
      const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
      const review = yield* ReviewService.ReviewService;
      const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
      const terminalManager = yield* TerminalManager.TerminalManager;
      const previewManager = yield* PreviewManager.PreviewManager;
      const portDiscovery = yield* PortScanner.PortDiscovery;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const modelManifest = yield* ModelManifest.ModelManifest;
      const providerLatestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const acpRegistryCatalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
      const acpRegistryRuntimeCoordinator =
        yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
      const providerAuth = yield* ProviderAuthService.ProviderAuthService;
      const providerInstallation = yield* makeProviderInstallation();
      const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
      const config = yield* ServerConfig.ServerConfig;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      const storageCleanup = yield* StorageCleanup.StorageCleanup;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const coworkOption = yield* Effect.serviceOption(CoworkService.CoworkService);
      const pathService = yield* Path.Path;
      const terminalTargetCwds = new Map<string, string>();
      const terminalMapKey = (threadId: string, terminalId?: string) =>
        `${threadId}:${terminalId ?? "default"}`;
      const collectRegisteredWorkspaceRoots = Effect.gen(function* () {
        const [projectShells, threadSnapshot] = yield* Effect.all([
          projectStore.listShells().pipe(Effect.orElseSucceed(() => [])),
          threadManagement.readShellSnapshot({ location: "active" }).pipe(
            Effect.flatten,
            Effect.orElseSucceed(() => null),
          ),
        ]);
        const allowedRoots: string[] = [];
        for (const project of projectShells) {
          if (project.workspaceRoot) allowedRoots.push(project.workspaceRoot);
        }
        for (const thread of threadSnapshot?.threads ?? []) {
          if (thread.worktreePath) allowedRoots.push(thread.worktreePath);
        }
        return allowedRoots;
      });
      const isWithinRegisteredWorkspace = (candidatePath: string) =>
        collectRegisteredWorkspaceRoots.pipe(
          Effect.flatMap((allowedRoots) =>
            Effect.promise(() =>
              SecurityScanService.isCwdWithinAllowedRoots(candidatePath, allowedRoots),
            ),
          ),
        );
      const assertRegisteredWorkspaceReadTarget = (cwd: string, relativePath: string) =>
        Effect.gen(function* () {
          const allowedRoots = yield* collectRegisteredWorkspaceRoots;
          const cwdAllowed = yield* Effect.promise(() =>
            SecurityScanService.isCwdWithinAllowedRoots(cwd, allowedRoots),
          );
          const trimmedRel = relativePath.trim();
          const absoluteRelAllowed =
            !pathService.isAbsolute(trimmedRel) ||
            (yield* Effect.promise(() =>
              SecurityScanService.isCwdWithinAllowedRoots(trimmedRel, allowedRoots),
            ));
          if (!cwdAllowed || !absoluteRelAllowed) {
            return yield* new ProjectReadFileError({
              cwd,
              relativePath,
              failure: "workspace_path_outside_root",
              operation: "read",
              cause: new Error(
                "Workspace read target must be inside a registered project or active worktree.",
              ),
            });
          }
        });
      const assertRegisteredWorkspaceWriteCwd = (cwd: string, relativePath: string) =>
        Effect.gen(function* () {
          const allowed = yield* isWithinRegisteredWorkspace(cwd);
          if (!allowed) {
            return yield* new ProjectWriteFileError({
              cwd,
              relativePath,
              failure: "workspace_path_outside_root",
              operation: "write-file",
              cause: new Error(
                "Workspace write target must be inside a registered project or active worktree.",
              ),
            });
          }
        });
      const assertGuestAccess = (input: {
        readonly cwd?: string | undefined;
        readonly branchName?: string | undefined;
        readonly threadId?: ThreadId | undefined;
        readonly terminalKey?: string | undefined;
        readonly operation: "read" | "write";
      }): Effect.Effect<void, CoworkError> =>
        Effect.gen(function* () {
          if (Option.isNone(coworkOption)) return;
          const cowork = coworkOption.value;
          const candidateCwds = new Set<string>();
          const candidateBranches = new Set<string>();
          if (input.cwd?.trim()) candidateCwds.add(input.cwd.trim());
          if (input.branchName?.trim()) candidateBranches.add(input.branchName.trim());
          if (input.terminalKey) {
            const recordedCwd = terminalTargetCwds.get(input.terminalKey);
            if (recordedCwd) candidateCwds.add(recordedCwd);
          }
          if (input.threadId) {
            const threadRecord = yield* threadManagement
              .getThreadRecords(input.threadId, [])
              .pipe(Effect.orElseSucceed(() => null));
            if (threadRecord?.thread.worktreePath) {
              candidateCwds.add(threadRecord.thread.worktreePath);
            }
            if (threadRecord?.thread.branch) {
              candidateBranches.add(threadRecord.thread.branch);
            }
          }
          for (const cwd of candidateCwds) {
            yield* cowork.assertGuestTargetAllowed({ cwd, operation: input.operation });
          }
          for (const branchName of candidateBranches) {
            yield* cowork.assertGuestTargetAllowed({ branchName, operation: input.operation });
          }
        });
      const guardedVcsAndProjectHandlers = createGuestGuardedVcsAndProjectHandlers({
        assertGuestAccess,
        getExistingProjectRoot: (projectId) =>
          projectService.getById(projectId).pipe(
            Effect.map(Option.map((project) => project.workspaceRoot)),
            Effect.orElseSucceed(() => Option.none()),
          ),
        executeProjectMutation: (mutation) => startup.enqueueCommand(mutateProject(mutation)),
        pullCurrentBranch: (cwd) => gitWorkflow.pullCurrentBranch(cwd),
        createWorktree: (input) => gitWorkflow.createWorktree(input),
        removeWorktree: (input) => gitWorkflow.removeWorktree(input),
        createRef: (input) => gitWorkflow.createRef(input),
        switchRef: (input) => gitWorkflow.switchRef(input),
        refreshGitStatus: (cwd) => refreshGitStatus(cwd).pipe(Effect.ignore),
      });
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
      const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
      yield* Effect.addFinalizer(() =>
        Ref.get(rpcClientIds).pipe(
          Effect.flatMap((clientIds) =>
            Effect.forEach(
              clientIds,
              (clientId) => backgroundPolicy.removeRpcClient(currentSessionId, clientId),
              {
                discard: true,
              },
            ),
          ),
          Effect.ignore,
        ),
      );
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
      const otlpEndpointCheck = yield* OtlpEndpointCheck.OtlpEndpointCheck;
      const automaticGitFetchInterval = serverSettings.getSettings.pipe(
        Effect.map(
          (settings) => resolveServerBackgroundActivitySettings(settings).automaticGitFetchInterval,
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read automatic Git fetch interval setting", {
            detail: cause.message,
          }).pipe(Effect.as(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
        ),
      );
      const sourceControlRepositories =
        yield* SourceControlRepositoryService.SourceControlRepositoryService;
      const withPullRequestViewer = pullRequests.withRoutingCredential;
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const sessions = yield* SessionStore.SessionStore;
      const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
      const hostResources = yield* HostResources.HostResources;
      const computerHardware = yield* ComputerHardware.ComputerHardware;
      const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
      const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
      const relayClient = yield* RelayClient.RelayClient;
      // A webhook URL starts agent runs, so only sessions that may operate
      // see it; read-only sessions still see the task itself.
      const withVisibleWebhookUrls = (result: ScheduledTaskListResult): ScheduledTaskListResult =>
        currentSession.scopes.includes(AuthOrchestrationOperateScope)
          ? result
          : {
              tasks: result.tasks.map(({ webhook: _webhook, ...task }) => task),
            };
      // RpcScopeAuthorization checks each RPC's declared scope before its handler
      // runs. This covers the one RPC whose scope depends on its input.
      const authorizeEffect = <A, E, R>(
        requiredScope: AuthEnvironmentScope,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
        currentSession.scopes.includes(requiredScope)
          ? effect
          : Effect.fail(rpcAuthorizationError(requiredScope));

      const acpRegistryProject = Effect.fn("ws.acpRegistry.project")(function* (
        projectId: ProjectId,
      ) {
        const project = yield* projectService.getById(projectId).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "project_not_found",
                message: `Project ${projectId} is unavailable.`,
                cause,
              }),
          ),
        );
        return yield* Option.match(project, {
          onNone: () =>
            Effect.fail(
              new AcpRegistryOperationError({
                reason: "project_not_found",
                message: `Project ${projectId} was not found.`,
              }),
            ),
          onSome: Effect.succeed,
        });
      });

      const acpSessionManager = Effect.fn("ws.acpRegistry.sessionManager")(function* (
        instanceId: ProviderInstanceId,
      ) {
        const instance = yield* providerInstances.getInstance(instanceId);
        if (instance === undefined) {
          return yield* new AcpRegistryOperationError({
            reason: "instance_not_found",
            message: `Provider instance ${instanceId} was not found.`,
          });
        }
        if (instance.acpSessionManagement === undefined) {
          return yield* new AcpRegistryOperationError({
            reason: "session_list_unsupported",
            message: `Provider instance ${instanceId} does not expose ACP session management.`,
          });
        }
        return { instance, manager: instance.acpSessionManagement };
      });

      const importedAcpThreadId = (input: {
        readonly driver: ProviderDriverKind;
        readonly instanceId: ProviderInstanceId;
        readonly sessionId: string;
      }) =>
        IdAllocator.deriveThreadFromProviderThread({
          driver: input.driver,
          providerInstanceId: input.instanceId,
          nativeThreadId: input.sessionId,
        });

      const listAcpRegistrySessions = Effect.fn("ws.acpRegistry.listSessions")(function* (
        input: AcpRegistryListSessionsInput,
      ) {
        const project = yield* acpRegistryProject(input.projectId);
        const { instance, manager } = yield* acpSessionManager(input.instanceId);
        const listed = yield* manager.listSessions({
          cwd: project.workspaceRoot,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        });
        const sessions = yield* Effect.forEach(
          listed.sessions,
          (session) => {
            const threadId = importedAcpThreadId({
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: session.sessionId,
            });
            return threadManagement.getThreadShell(threadId).pipe(
              Effect.map((thread) => ({
                ...session,
                importedThreadId: thread === null ? null : threadId,
              })),
              Effect.mapError(
                (cause) =>
                  new AcpRegistryOperationError({
                    reason: "session_import_failed",
                    message: "Could not inspect existing imported ACP sessions.",
                    cause,
                  }),
              ),
            );
          },
          { concurrency: 16 },
        );
        return { ...listed, sessions };
      });

      const importAcpRegistrySession = Effect.fn("ws.acpRegistry.importSession")(function* (
        input: AcpRegistryImportSessionInput,
      ) {
        return yield* acpRegistryRuntimeCoordinator.withSessionMutation(
          Effect.gen(function* () {
            yield* acpRegistryProject(input.projectId);
            const { instance } = yield* acpSessionManager(input.instanceId);
            const providerSnapshot = yield* instance.snapshot.getSnapshot;
            if (
              providerSnapshot.nativeSessions?.canLoad !== true &&
              providerSnapshot.nativeSessions?.canResume !== true
            ) {
              return yield* new AcpRegistryOperationError({
                reason: "session_resume_unsupported",
                message: "The ACP agent cannot load or resume native sessions.",
              });
            }
            const threadId = importedAcpThreadId({
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: input.sessionId,
            });
            const existing = yield* threadManagement.getThreadShell(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryOperationError({
                    reason: "session_import_failed",
                    message: "Could not inspect the imported ACP session mapping.",
                    cause,
                  }),
              ),
            );
            if (existing !== null) return { threadId, imported: false } as const;

            const provider = (yield* providerRegistry.getProviders).find(
              (candidate) => candidate.instanceId === input.instanceId,
            );
            const model =
              provider?.models.find((candidate) => candidate.isDefault)?.slug ??
              provider?.models[0]?.slug ??
              "default";
            const commandId = CommandId.make(yield* crypto.randomUUIDv4.pipe(Effect.orDie));
            const launched = yield* Effect.result(
              startup.enqueueCommand(
                threadLaunch.launch({
                  commandId,
                  threadId,
                  projectId: input.projectId,
                  title: input.title ?? "Imported ACP session",
                  modelSelection: { instanceId: input.instanceId, model },
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  workspaceStrategy: { type: "root" },
                  importedNativeThread: {
                    ref: {
                      driver: instance.driverKind,
                      nativeId: input.sessionId,
                      strength: "strong",
                    },
                    metadata: {
                      itemIdentityVersion: 2,
                      ...(input.title === undefined ? {} : { title: input.title }),
                      ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
                    },
                  },
                  createdBy: "user",
                  creationSource: "web",
                }),
              ),
            );
            if (Result.isFailure(launched)) {
              const racedImport = yield* threadManagement.getThreadShell(threadId).pipe(
                Effect.mapError(
                  (cause) =>
                    new AcpRegistryOperationError({
                      reason: "session_import_failed",
                      message: "Could not inspect the imported ACP session after launch failed.",
                      cause,
                    }),
                ),
              );
              if (racedImport !== null) return { threadId, imported: false } as const;
              return yield* new AcpRegistryOperationError({
                reason: "session_import_failed",
                message: "Could not create a Workshop thread for the ACP session.",
                cause: launched.failure,
              });
            }
            return { threadId, imported: true } as const;
          }),
        );
      });

      const deleteAcpRegistrySession = Effect.fn("ws.acpRegistry.deleteSession")(function* (
        input: AcpRegistryDeleteSessionInput,
      ) {
        return yield* acpRegistryRuntimeCoordinator.withSessionMutation(
          Effect.gen(function* () {
            const project = yield* acpRegistryProject(input.projectId);
            const { instance, manager } = yield* acpSessionManager(input.instanceId);
            const snapshot = yield* instance.snapshot.getSnapshot;
            if (snapshot.nativeSessions?.canDelete !== true) {
              return yield* new AcpRegistryOperationError({
                reason: "session_delete_unsupported",
                message: "The ACP agent does not advertise session deletion.",
              });
            }
            const threadId = importedAcpThreadId({
              driver: instance.driverKind,
              instanceId: input.instanceId,
              sessionId: input.sessionId,
            });
            const importedThread = yield* threadManagement.getThreadShell(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryOperationError({
                    reason: "session_delete_failed",
                    message: "Could not inspect the imported ACP session mapping.",
                    cause,
                  }),
              ),
            );
            if (importedThread !== null) {
              return yield* new AcpRegistryOperationError({
                reason: "session_delete_failed",
                message:
                  "Delete the imported Workshop thread before deleting its native ACP session.",
              });
            }
            yield* manager.deleteSession({
              cwd: project.workspaceRoot,
              sessionId: input.sessionId,
            });
            return { deleted: true } as const;
          }),
        );
      });

      const listAcpRegistryProviders = Effect.fn("ws.acpRegistry.listProviders")(function* (
        input: AcpRegistryListProvidersInput,
      ) {
        const project = yield* acpRegistryProject(input.projectId);
        const { instance, manager } = yield* acpSessionManager(input.instanceId);
        const snapshot = yield* instance.snapshot.getSnapshot;
        if (snapshot.configurableProviders !== true) {
          return yield* new AcpRegistryOperationError({
            reason: "providers_unsupported",
            message: "The ACP agent does not advertise provider configuration.",
          });
        }
        return yield* manager.listProviders(project.workspaceRoot);
      });

      const setAcpRegistryProvider = Effect.fn("ws.acpRegistry.setProvider")(function* (
        input: AcpRegistrySetProviderInput,
      ) {
        const project = yield* acpRegistryProject(input.projectId);
        const { manager } = yield* acpSessionManager(input.instanceId);
        if (input.headers !== undefined && Object.keys(input.headers).length > 32) {
          return yield* new AcpRegistryOperationError({
            reason: "provider_configuration_failed",
            message: "ACP provider configuration accepts at most 32 headers.",
          });
        }
        const listed = yield* manager.listProviders(project.workspaceRoot);
        const provider = listed.providers.find(
          (candidate) => candidate.providerId === input.providerId,
        );
        if (provider === undefined || !provider.supported.includes(input.apiType)) {
          return yield* new AcpRegistryOperationError({
            reason: "provider_configuration_failed",
            message: `Provider ${input.providerId} does not support ${input.apiType}.`,
          });
        }
        yield* providerSessionManager.closeInstance(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "provider_configuration_failed",
                message: "Could not stop live sessions before updating the ACP provider.",
                cause,
              }),
          ),
        );
        yield* manager.setProvider({
          cwd: project.workspaceRoot,
          providerId: input.providerId,
          apiType: input.apiType,
          baseUrl: input.baseUrl,
          ...(input.headers === undefined ? {} : { headers: input.headers }),
        });
        yield* providerRegistry.refreshInstance(input.instanceId);
        return { configured: true } as const;
      });

      const disableAcpRegistryProvider = Effect.fn("ws.acpRegistry.disableProvider")(function* (
        input: AcpRegistryDisableProviderInput,
      ) {
        const project = yield* acpRegistryProject(input.projectId);
        const { manager } = yield* acpSessionManager(input.instanceId);
        const listed = yield* manager.listProviders(project.workspaceRoot);
        const provider = listed.providers.find(
          (candidate) => candidate.providerId === input.providerId,
        );
        if (provider === undefined || provider.required) {
          return yield* new AcpRegistryOperationError({
            reason: "provider_configuration_failed",
            message:
              provider === undefined
                ? `Provider ${input.providerId} was not advertised by the ACP agent.`
                : `Provider ${input.providerId} is required and cannot be disabled.`,
          });
        }
        yield* providerSessionManager.closeInstance(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "provider_configuration_failed",
                message: "Could not stop live sessions before disabling the ACP provider.",
                cause,
              }),
          ),
        );
        yield* manager.disableProvider({
          cwd: project.workspaceRoot,
          providerId: input.providerId,
        });
        yield* providerRegistry.refreshInstance(input.instanceId);
        return { disabled: true } as const;
      });
      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks(),
          clientSessions: serverAuth.listClientSessions(currentSessionId),
        }).pipe(
          Effect.mapError(
            (error) =>
              new AuthAccessStreamError({
                message: error.message,
              }),
          ),
        );

      const loadServerConfig = (options: { readonly usageLimitsCommand: boolean }) =>
        Effect.gen(function* () {
          const keybindingsConfig = yield* keybindings.loadConfigState;
          const currentProviders = yield* providerRegistry.getProviders;
          const providers = options.usageLimitsCommand
            ? withUsageLimitsCommands(currentProviders, yield* usageLimitSources.current)
            : currentProviders;
          const settings = ServerSettings.redactServerSettingsForClient(
            yield* serverSettings.getSettings,
          );
          const environment = yield* serverEnvironment.getDescriptor;
          const auth = yield* serverAuth.getDescriptor();
          const scratchWorkspaceRoot = yield* managedFolders.scratchRoot;
          const editorConfig = yield* resolveEditorConfig(
            yield* resolveAvailableEditorsForConfig(externalLauncher.resolveAvailableEditors()),
            resolveFileManagerRevealKindForConfig(externalLauncher.resolveFileManagerRevealKind()),
          );

          return {
            environment,
            auth,
            cwd: config.cwd,
            keybindingsConfigPath: config.keybindingsConfigPath,
            keybindings: keybindingsConfig.keybindings,
            issues: keybindingsConfig.issues,
            providers,
            inferenceServers: yield* inferenceServers.current,
            ...editorConfig,
            // Same discovery-with-timeout treatment as editors: a slow probe
            // must not stall server.getConfig, so it degrades to no targets.
            remoteOpenTargets: yield* resolveAvailableEditorsForConfig(
              remoteOpenTargets.resolveTargets(),
            ),
            directEndpoints: yield* resolveAvailableEditorsForConfig(directEndpoints.resolve()),
            observability: {
              logsDirectoryPath: config.logsDir,
              localTracingEnabled: true,
              ...(config.otlpTracesUrl !== undefined
                ? { otlpTracesUrl: redactEndpointUrlCredentials(config.otlpTracesUrl) }
                : {}),
              otlpTracesEnabled: config.otlpTracesUrl !== undefined,
              ...(config.otlpMetricsUrl !== undefined
                ? { otlpMetricsUrl: redactEndpointUrlCredentials(config.otlpMetricsUrl) }
                : {}),
              otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
              ...(config.otlpLogsUrl !== undefined
                ? { otlpLogsUrl: redactEndpointUrlCredentials(config.otlpLogsUrl) }
                : {}),
              otlpLogsEnabled: config.otlpLogsUrl !== undefined,
            },
            settings,
            shellResumeCompletionMarker: true,
            threadResumeCompletionMarker: true,
            threadSnapshotPagination: true,
            threadFind: true,
            threadFindProgressive: true,
            ...Option.match(scratchWorkspaceRoot, {
              onNone: () => ({}),
              onSome: (root) => ({ scratchWorkspaceRoot: root }),
            }),
            newProjectsRoot: managedFolders.namedProjectsRoot,
          };
        });

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

      const getOrchestrationV2ArchivedShellSnapshot = Effect.gen(function* () {
        const { threads, projects, snapshotSequence } = yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot({ location: "archive" }),
          listProjects: projectStore.listShells(),
          latestSequence: applicationEvents.latestApplicationSequence,
        });
        return {
          schemaVersion: threads.schemaVersion,
          snapshotSequence,
          projects,
          threads: threads.archivedThreads,
        } as const;
      }).pipe(
        Effect.flatMap((snapshot) =>
          enrichProjectShells(snapshot.projects).pipe(
            Effect.map(({ projects }) => ({ ...snapshot, projects })),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetShellSnapshotError({
              message: "Failed to load archived thread snapshot",
              cause,
            }),
        ),
      );

      const subscribeOrchestrationV2ArchivedShell = Effect.fn(
        "ws.orchestrationV2.subscribeArchivedShell",
      )(function* () {
        const snapshot = yield* getOrchestrationV2ArchivedShellSnapshot;
        const live = threadManagement
          .streamStoredEventsFrom({ afterSequence: snapshot.snapshotSequence })
          .pipe(
            Stream.groupedWithin(512, Duration.millis(50)),
            Stream.mapEffect((events) =>
              Effect.forEach(
                coalesceStoredThreadEvents(Array.from(events)),
                (stored) =>
                  threadManagement
                    .getThreadShell(stored.event.threadId)
                    .pipe(
                      Effect.map((shell) =>
                        archivedShellStreamItemFromThreadShell({ stored, shell }),
                      ),
                    ),
                { concurrency: 8 },
              ),
            ),
            Stream.flatMap(Stream.fromIterable),
            Stream.filterMap((item) => (item === null ? Result.failVoid : Result.succeed(item))),
            (stream) => bufferLiveStream(stream),
            Stream.mapError(
              (cause) =>
                new OrchestrationV2GetShellSnapshotError({
                  message: "Failed while streaming archived threads",
                  cause,
                }),
            ),
          );
        return Stream.concat(rpcInitialItems([{ kind: "snapshot" as const, snapshot }]), live);
      });

      const mutateProject = Effect.fn("ws.projects.mutate")(function* (mutation: ProjectMutation) {
        const result = yield* projectMutationOperation(projectService, mutation);
        if (mutation.type === "project.delete")
          yield* projectCloneTracker.discard(mutation.projectId);
        return result;
      });

      const coreHandlers = ServerWsCoreRpcGroup.of({
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) => {
          const targetThreadId =
            command.type === "thread.fork" || command.type === "thread.merge_back"
              ? command.targetThreadId
              : command.type === "delegated_task.request" ||
                  command.type === "delegated_task.wake-policy" ||
                  command.type === "delegated_task.completion-delivery.acknowledge" ||
                  command.type === "delegated_task.completion-delivery.dispose" ||
                  command.type === "thread.created.record"
                ? command.parentThreadId
                : command.threadId;
          const commandWorktreePath =
            "worktreePath" in command && typeof command.worktreePath === "string"
              ? command.worktreePath
              : undefined;
          const commandBranch =
            "branch" in command && typeof command.branch === "string" ? command.branch : undefined;
          return Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": command.commandId,
            "orchestration_v2.command_type": command.type,
            "orchestration_v2.thread_id": targetThreadId,
            ...(command.type === "thread.fork" || command.type === "thread.merge_back"
              ? { "orchestration_v2.source_thread_id": command.sourceThreadId }
              : {}),
          }).pipe(
            Effect.andThen(
              assertGuestAccess({
                cwd: commandWorktreePath,
                branchName: commandBranch,
                threadId: targetThreadId,
                operation: "write",
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: cause.message,
                      detail: cause.message,
                      cause,
                    }),
                ),
              ),
            ),
            Effect.andThen(
              startup
                .enqueueCommand(
                  // A retry also restarts the preparation work the launch owns.
                  (command.type === "prepared-run.retry"
                    ? threadLaunch.retryPreparation(command)
                    : ThreadMessageIntake.dispatchCommand(
                        ThreadManagementService.withCreationProvenance(command, {
                          createdBy: "user",
                          creationSource:
                            "creationSource" in command ? command.creationSource : "web",
                        }),
                      )
                  ).pipe(Effect.provide(intakeContext)),
                )
                .pipe(
                  Effect.map((result) => ({ sequence: result.sequence })),
                  Effect.mapError((cause) => {
                    const detail = userFacingDispatchErrorMessage(cause);
                    return new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: detail ?? "Failed to dispatch orchestration V2 command",
                      ...(detail === undefined ? {} : { detail }),
                      cause,
                    });
                  }),
                ),
            ),
          );
        },
        [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: (input) => threadManagement.stopWorkflow(input),
        [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: (input) =>
          readWorkflowScript({ scriptPath: input.scriptPath }),
        [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input) =>
          threadManagement.getTurnItem(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: "Failed to load turn item",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: (input) =>
          checkpointDiffQuery.getTurnDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetTurnDiffError({
                  message: "Failed to load turn diff",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: (input) =>
          checkpointDiffQuery.getFullThreadDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetFullThreadDiffError({
                  message: "Failed to load full thread diff",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.searchThread]: (input) =>
          threadManagement
            .searchThread(input)
            .pipe(Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause }))),
        [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: (input) =>
          threadManagement
            .searchThreadStream(input)
            .pipe(Stream.mapError((cause) => new OrchestrationV2SearchThreadError({ cause }))),
        [ORCHESTRATION_V2_WS_METHODS.searchThreads]: (input) =>
          threadSearch.search(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Failed to search threads",
                  cause,
                }),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: (_input) =>
          getOrchestrationV2ArchivedShellSnapshot,
        [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(
              // Pre-pagination clients still call this compatibility endpoint.
              // Keep stale clients from materializing an unbounded transcript.
              threadManagement
                .getThreadSnapshotWindow(input.threadId, {
                  rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                })
                .pipe(
                  Effect.map((snapshot) =>
                    projectThreadProjectionForWire(
                      buildBoundedThreadProjection({
                        projection: snapshot.projection,
                        snapshotSequence: snapshot.snapshotSequence,
                      }).projection,
                    ),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationV2GetThreadProjectionError({
                        threadId: input.threadId,
                        message: `Failed to load orchestration V2 thread ${input.threadId}`,
                        cause,
                      }),
                  ),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": input.commandId,
            "orchestration_v2.project_id": input.projectId,
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  ThreadMessageIntake.launchThread({
                    commandId: input.commandId,
                    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                    ...(input.reuseExistingThread === undefined
                      ? {}
                      : { reuseExistingThread: input.reuseExistingThread }),
                    projectId: input.projectId,
                    title: input.title,
                    ...(input.generateTitle === undefined
                      ? {}
                      : { generateTitle: input.generateTitle }),
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    workspaceStrategy: input.workspaceStrategy,
                    ...(input.approvedConsentId === undefined
                      ? {}
                      : { approvedConsentId: input.approvedConsentId }),
                    ...(input.includeMemoryIds === undefined
                      ? {}
                      : { includeMemoryIds: input.includeMemoryIds }),
                    ...(input.initialMessage === undefined
                      ? {}
                      : {
                          initialMessage: {
                            ...(input.initialMessage.messageId === undefined
                              ? {}
                              : { messageId: input.initialMessage.messageId }),
                            text: input.initialMessage.text,
                            attachments: input.initialMessage.attachments,
                            ...(input.initialMessage.context === undefined
                              ? {}
                              : { context: input.initialMessage.context }),
                          },
                        }),
                    createdBy: "user",
                    creationSource: input.creationSource ?? "web",
                  }).pipe(Effect.provide(intakeContext)),
                )
                .pipe(
                  Effect.map((result) => ({
                    ...result,
                    projection: projectThreadProjectionForWire(result.projection),
                  })),
                  Effect.catchTags({
                    AttachmentClaimError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: cause.message,
                        cause,
                      }),
                    ThreadLaunchError: (cause) => {
                      const detail =
                        cause.operation === "dispatch-message"
                          ? userFacingDispatchErrorMessage(cause.cause)
                          : undefined;
                      return new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: detail ?? "Failed to launch thread",
                        cause,
                      });
                    },
                    ServerRuntimeStartupError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: "Failed to launch thread",
                        cause,
                      }),
                    ThreadManagementProviderInstanceDisabledError: (cause) =>
                      new OrchestrationV2ThreadLaunchError({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        message: cause.message,
                        cause,
                      }),
                  }),
                ),
            ),
          ),
        [ORCHESTRATION_V2_WS_METHODS.subscribeArchivedShell]: (_input) =>
          Stream.unwrap(subscribeOrchestrationV2ArchivedShell()),
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
          Stream.unwrap(subscribeOrchestrationV2Shell(input)),
        [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
          Stream.unwrap(
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(subscribeOrchestrationV2Thread(input)),
            ),
          ),
        [WS_METHODS.scheduledTasksList]: (_input) =>
          scheduledTasks.list().pipe(Effect.map(withVisibleWebhookUrls)),
        [WS_METHODS.scheduledTasksSubscribe]: (_input) =>
          scheduledTasks.subscribeList().pipe(Stream.map(withVisibleWebhookUrls)),
        [WS_METHODS.scheduledTasksUpsert]: (input) => scheduledTasks.upsert(input),
        [WS_METHODS.scheduledTasksSetEnabled]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.setEnabled(input)),
          ),
        [WS_METHODS.scheduledTasksDelete]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.delete(input)),
          ),
        [WS_METHODS.scheduledTasksRunNow]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.runNow(input)),
          ),
        [WS_METHODS.scheduledTasksRotateWebhookToken]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.rotateWebhookToken(input)),
          ),
        [WS_METHODS.secretsAnswerRequest]: (input) =>
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(secretRequests.answer(input)),
          ),
        [WS_METHODS.scheduledTasksListWebhookDeliveries]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.listWebhookDeliveries(input)),
          ),
        [WS_METHODS.scheduledTasksGetWebhookDelivery]: (input) =>
          Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
            Effect.andThen(scheduledTasks.getWebhookDelivery(input)),
          ),
        [WS_METHODS.serverProbe]: (_input) => Effect.succeed({}),
        [WS_METHODS.serverGetConfig]: (_input) => loadServerConfig({ usageLimitsCommand: false }),
        [WS_METHODS.serverSearchAcpRegistry]: (input) =>
          acpRegistryCatalog
            .search(input)
            .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
        [WS_METHODS.serverPrepareAcpRegistryAgent]: (input) =>
          Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
            Effect.andThen(
              acpRegistryCatalog
                .prepare(input)
                .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
            ),
          ),
        [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: (input) =>
          Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
            Effect.andThen(
              acpRegistryCatalog
                .uninstallManagedBinary(input)
                .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
            ),
          ),
        [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: (input) =>
          Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
            Effect.andThen(
              acpRegistryRuntimeCoordinator
                .acceptUrlAuthentication(input)
                .pipe(Effect.map((accepted) => ({ accepted }))),
            ),
          ),
        [WS_METHODS.serverListAcpRegistrySessions]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(listAcpRegistrySessions(input))),
        [WS_METHODS.serverImportAcpRegistrySession]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(importAcpRegistrySession(input))),
        [WS_METHODS.serverDeleteAcpRegistrySession]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(deleteAcpRegistrySession(input))),
        [WS_METHODS.serverListAcpRegistryProviders]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(listAcpRegistryProviders(input))),
        [WS_METHODS.serverSetAcpRegistryProvider]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(setAcpRegistryProvider(input))),
        [WS_METHODS.serverDisableAcpRegistryProvider]: (input) =>
          Effect.annotateCurrentSpan({
            "provider.instance_id": input.instanceId,
            "project.id": input.projectId,
          }).pipe(Effect.andThen(disableAcpRegistryProvider(input))),
        [WS_METHODS.serverLogoutAcpRegistry]: (input) =>
          Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const { instance, manager } = yield* acpSessionManager(input.instanceId);
                const snapshot = yield* instance.snapshot.getSnapshot;
                if (snapshot.auth.canLogout !== true) {
                  return yield* new AcpRegistryOperationError({
                    reason: "logout_unsupported",
                    message: "The ACP agent does not advertise logout.",
                  });
                }
                if (instance.auth) {
                  yield* providerAuth.logout(input).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AcpRegistryOperationError({
                          reason: "logout_failed",
                          message: "Could not sign out of the ACP agent.",
                          cause,
                        }),
                    ),
                  );
                } else {
                  yield* providerSessionManager.closeInstance(input.instanceId).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AcpRegistryOperationError({
                          reason: "logout_failed",
                          message: "Could not stop live sessions before ACP logout.",
                          cause,
                        }),
                    ),
                  );
                  yield* manager.logout(config.cwd);
                }
                yield* providerRegistry.refreshInstance(input.instanceId);
                return { loggedOut: true } as const;
              }),
            ),
          ),
        [WS_METHODS.serverGetInferenceUsage]: (input) => inferenceRequests.summarize(input.window),
        [WS_METHODS.serverGetThreadInferenceRequest]: (input) =>
          inferenceRequests.latestForThread(input.threadId).pipe(Effect.map((last) => ({ last }))),
        [WS_METHODS.serverGetThreadInferenceStop]: (input) =>
          inferenceStops.latest(input.threadId).pipe(Effect.map((stop) => ({ stop }))),
        [WS_METHODS.serverCheckInferenceModelImages]: (input) => inferenceImageChecks.check(input),
        [WS_METHODS.serverDiscoverInferenceServers]: () => inferenceDiscovery.discover(),
        [WS_METHODS.serverGetComputerHardware]: () => computerHardware.read,
        [WS_METHODS.serverPullInferenceModel]: (input) => inferenceModelPull.pull(input),
        [WS_METHODS.serverRefreshInferenceServers]: (input) =>
          inferenceServers
            .refresh(input.id)
            .pipe(Effect.map((snapshots) => ({ inferenceServers: snapshots }))),
        [WS_METHODS.serverRefreshProviders]: (input) =>
          Effect.gen(function* () {
            // Only explicit catalog refreshes bypass Haven's caches. Workspace
            // discovery and background status checks retain their timers.
            if (input.refreshModels) {
              yield* modelManifest.forceRefresh;
              const instances = yield* providerInstances.listInstances;
              yield* Effect.forEach(
                instances.filter(
                  (instance) =>
                    input.instanceId === undefined || input.instanceId === instance.instanceId,
                ),
                (instance) =>
                  Effect.gen(function* () {
                    yield* instance.invalidateCaches ?? Effect.void;
                    const maintenance = yield* instance.snapshot.resolveMaintenance({
                      fresh: true,
                    });
                    if (maintenance.packageName)
                      yield* providerLatestVersions.invalidate(maintenance.packageName);
                  }),
                { concurrency: "unbounded", discard: true },
              );
            }
            // An untargeted refresh is "re-read everything's status", which
            // includes quota from configured usage-limit sources. Awaited,
            // not forked: the RPC scope closes on return and would
            // interrupt a fork before the hub answered.
            if (input.instanceId === undefined) {
              yield* usageLimitSources.refresh;
            }
            let providers = yield* input.cwd !== undefined && input.instanceId !== undefined
              ? providerRegistry.refreshWorkspaceSnapshot({
                  instanceId: input.instanceId,
                  cwd: input.cwd,
                  fresh: input.fresh === true,
                })
              : input.instanceId !== undefined
                ? providerRegistry.refreshInstance(input.instanceId)
                : providerRegistry.refresh();
            if (input.refreshModels) {
              const instances = yield* providerInstances.listInstances;
              for (const instance of instances) {
                if (
                  !instance.refreshModels ||
                  (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
                  !providers.some(
                    (provider) =>
                      provider.instanceId === instance.instanceId &&
                      provider.enabled &&
                      provider.installed,
                  )
                )
                  continue;
                yield* instance.refreshModels().pipe(
                  Effect.mapError(
                    (error) =>
                      new ProviderSetupError({
                        instanceId: instance.instanceId,
                        operation: "refresh-models",
                        detail: error.detail,
                      }),
                  ),
                );
                providers = yield* providerRegistry.refreshInstance(instance.instanceId);
              }
            }
            return { providers };
          }),
        [WS_METHODS.mcpAppsCallTool]: (input) => mcpAppRequests.callTool(input),
        [WS_METHODS.mcpAppsToolInfo]: (input) => mcpAppRequests.toolInfo(input),
        [WS_METHODS.mcpAppsUpdateModelContext]: (input) => mcpAppRequests.updateModelContext(input),
        [WS_METHODS.mcpAppsReadResource]: (input) => mcpAppRequests.readResource(input),
        [WS_METHODS.providerUploadFeedback]: (input) =>
          Effect.gen(function* () {
            const projection = yield* threadManagement.getThreadRecords(input.threadId, [
              "providerThreads",
            ]);
            const providerThread =
              projection.providerThreads.find(
                (candidate) => candidate.id === projection.thread.activeProviderThreadId,
              ) ?? projection.providerThreads.at(-1);
            const providerSessionId = providerThread?.providerSessionId ?? null;
            if (providerThread === undefined || providerSessionId === null) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: "No provider session has run in this thread yet.",
                }),
              );
            }
            const runtime = Option.getOrNull(yield* providerSessionsV2.get(providerSessionId));
            if (runtime === null) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: "The provider session is no longer running. Send a message first.",
                }),
              );
            }
            if (runtime.uploadFeedback === undefined) {
              return yield* Effect.fail(
                new ProviderUploadFeedbackError({
                  threadId: input.threadId,
                  cause: `Provider '${runtime.driver}' does not support feedback uploads.`,
                }),
              );
            }
            return yield* runtime.uploadFeedback({
              providerThread,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            });
          }).pipe(
            Effect.mapError((cause) =>
              isProviderUploadFeedbackError(cause)
                ? cause
                : new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause,
                  }),
            ),
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          providerMaintenanceRunner.updateProvider(input),
        [WS_METHODS.providerConsumeResetCredit]: (input) =>
          Effect.gen(function* () {
            if ("sourceId" in input) return yield* usageLimitSources.consumeResetCredit(input);
            const instance = yield* providerInstances.getInstance(input.instanceId);
            // A disabled instance must not spend anything on its account.
            if (instance === undefined || !instance.enabled) {
              return yield* new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "consume-reset-credit",
                detail: instance ? "This provider is disabled." : "Provider instance not found.",
              });
            }
            if (instance.consumeResetCredit === undefined) {
              return yield* new ProviderSetupError({
                instanceId: input.instanceId,
                operation: "consume-reset-credit",
                detail: "This provider does not bank reset credits.",
              });
            }
            const outcome = yield* instance.consumeResetCredit().pipe(
              Effect.mapError(
                (error) =>
                  new ProviderSetupError({
                    instanceId: input.instanceId,
                    operation: "consume-reset-credit",
                    detail: error.detail,
                    cause: error,
                  }),
              ),
            );
            return { outcome };
          }),
        [WS_METHODS.providerAuthStart]: (input) => providerAuth.start(input, currentSessionId),
        [WS_METHODS.providerAuthRespond]: (input) =>
          Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
            Effect.andThen(providerAuth.respond(input, currentSessionId)),
          ),
        [WS_METHODS.providerAuthComplete]: (input) =>
          providerAuth.complete(input, currentSessionId),
        [WS_METHODS.chatGptReconnectProfile]: (input) => providerAuth.reconnectProfile(input),
        [WS_METHODS.chatGptImportProfile]: (input) => providerAuth.importProfile(input),
        [WS_METHODS.chatGptHandoffSubscribe]: (input) =>
          subscribeChatGptHandoff(input, currentSessionId),
        [WS_METHODS.codexAuthCallbackSubscribe]: (input) => subscribeCodexAuthCallback(input),
        [WS_METHODS.providerAuthCancel]: (input) => providerAuth.cancel(input, currentSessionId),
        [WS_METHODS.providerAuthLogout]: (input) => providerAuth.logout(input),
        [WS_METHODS.providerAuthSubscribe]: (input) =>
          providerAuth.subscribe(input, currentSessionId),
        [WS_METHODS.providerInstallStart]: (input) => providerInstallation.start(input),
        [WS_METHODS.providerInstallCancel]: (input) => providerInstallation.cancel(input),
        [WS_METHODS.providerInstallSubscribe]: (input) => providerInstallation.subscribe(input),
        [WS_METHODS.providerInstallRemove]: (input) => providerInstallation.remove(input),
        [WS_METHODS.serverUpdateServer]: (input) => serverSelfUpdate.update(input),
        [WS_METHODS.serverUpdateServerWithProgress]: (input) =>
          Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) =>
            serverSelfUpdate
              .update(input, (stage) =>
                Queue.offer(queue, {
                  type: "progress",
                  stage,
                }).pipe(Effect.asVoid),
              )
              .pipe(
                Effect.flatMap((result) =>
                  Queue.offer(queue, {
                    type: "complete",
                    result,
                  }),
                ),
                Effect.catchTags({
                  ServerSelfUpdateError: (error) => Queue.fail(queue, error),
                }),
                Effect.catchCause((cause) => Queue.failCause(queue, cause)),
                Effect.ensuring(Queue.end(queue)),
                Effect.forkScoped,
              ),
          ),
        [WS_METHODS.serverCommitDesktopUpdate]: (input) =>
          serverSelfUpdate.commitDesktopUpdate(input.requestId),
        [WS_METHODS.serverUpsertKeybinding]: (rule) =>
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
        [WS_METHODS.serverRemoveKeybinding]: (rule) =>
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
        [WS_METHODS.serverRunStorageCleanup]: () => storageCleanup.runNow,
        [WS_METHODS.serverGetStorageCleanupReport]: () => storageCleanup.reports,
        [WS_METHODS.serverGetSettings]: (_input) =>
          serverSettings.getSettings.pipe(Effect.map(ServerSettings.redactServerSettingsForClient)),
        [WS_METHODS.serverUpdateSettings]: ({ patch, providerInstanceMutation }) =>
          Effect.gen(function* () {
            const deviceHosts = patch.deviceHosts
              ? yield* remoteSshDeviceHosts(patch.deviceHosts).pipe(
                  Effect.provide(deviceHostContext),
                )
              : undefined;
            const nextPatch = { ...patch, ...(deviceHosts ? { deviceHosts } : {}) };
            const settings = yield* providerInstanceMutation === undefined
              ? serverSettings.updateSettings(nextPatch)
              : serverSettings.updateProviderInstance(providerInstanceMutation, nextPatch);
            return ServerSettings.redactServerSettingsForClient(settings);
          }),
        [WS_METHODS.serverDiscoverSourceControl]: (_input) => sourceControlDiscovery.discover,
        [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
          TraceDiagnostics.readTraceDiagnostics({
            traceFilePath: config.serverTracePath,
            maxFiles: config.traceMaxFiles,
          }),
        [WS_METHODS.serverGetProcessDiagnostics]: (_input) => processDiagnostics.read,
        [WS_METHODS.serverGetHostResources]: (_input) => hostResources.read,
        [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
          processResourceMonitor.readHistory(input),
        [WS_METHODS.serverGetResourceTelemetryHistory]: (input) =>
          resourceTelemetry.readHistory(input),
        [WS_METHODS.serverGetUsageSummary]: (input) =>
          providerRegistry.getProviders.pipe(
            Effect.flatMap((providers) =>
              usage.readSummary(input, collectLocalUsageModels(providers)),
            ),
          ),
        [WS_METHODS.serverRefreshUsageRates]: (_input) => usage.refreshRates,
        [WS_METHODS.serverRetryResourceTelemetry]: (_input) => resourceTelemetry.retry,
        [WS_METHODS.serverCheckOtlpEndpoint]: (input) => otlpEndpointCheck.check(input),
        [WS_METHODS.serverSignalProcess]: (input) => processDiagnostics.signal(input),
        [WS_METHODS.serverReportClientActivity]: (input, metadata) =>
          Ref.update(rpcClientIds, (clientIds) => {
            const next = new Set(clientIds);
            next.add(RpcClientId.make(metadata.client.id));
            return next;
          }).pipe(
            Effect.andThen(
              backgroundPolicy.reportClientActivity(
                currentSessionId,
                RpcClientId.make(metadata.client.id),
                input,
              ),
            ),
          ),
        [WS_METHODS.serverReportHostPowerState]: (input) =>
          backgroundPolicy.reportHostPowerState(input),
        [WS_METHODS.serverGetBackgroundPolicy]: (_input) => backgroundPolicy.snapshot,
        [WS_METHODS.cloudGetRelayClientStatus]: (_input) => relayClient.resolve,
        [WS_METHODS.cloudInstallRelayClient]: (_input) =>
          Stream.callback<RelayClientInstallProgressEvent, RelayClientInstallFailedError>((queue) =>
            relayClient
              .installWithProgress((event) => Queue.offer(queue, event).pipe(Effect.asVoid))
              .pipe(
                Effect.flatMap((status) =>
                  Queue.offer(queue, {
                    type: "complete",
                    status,
                  }),
                ),
                Effect.catchTags({
                  RelayClientInstallError: (error) =>
                    Queue.fail(
                      queue,
                      new RelayClientInstallFailedError({
                        reason: error.reason,
                        message: error.message,
                      }),
                    ),
                }),
                Effect.andThen(Queue.end(queue)),
                Effect.forkScoped,
              ),
          ),
      });
      const workspaceHandlers = ServerWsWorkspaceRpcGroup.of({
        [WS_METHODS.pullRequestsList]: (input) => pullRequests.list(input),
        [WS_METHODS.pullRequestsListStats]: (input) => pullRequests.listStats(input),
        [WS_METHODS.pullRequestsRoutingIdentity]: (input) => pullRequests.routingIdentity(input),
        [WS_METHODS.pullRequestsRouting]: (input) => pullRequests.routing(input),
        [WS_METHODS.pullRequestsSummary]: (input) =>
          withPullRequestViewer(input, pullRequests.summary(input)),
        [WS_METHODS.pullRequestsStack]: (input) =>
          withPullRequestViewer(input, pullRequests.stack(input)),
        [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
          resolvePullRequestSyncKey(input).pipe(
            Effect.flatMap((key) =>
              key === null
                ? Effect.succeed({ threads: [] })
                : listLinkedPullRequestThreads(key).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  ),
            ),
          ),
        [WS_METHODS.pullRequestsDetail]: (input) =>
          withPullRequestViewer(input, pullRequests.detail(input)),
        [WS_METHODS.pullRequestsPreview]: (input) =>
          withPullRequestViewer(input, pullRequests.preview(input)),
        [WS_METHODS.pullRequestsChecks]: (input) =>
          withPullRequestViewer(input, pullRequests.checks(input)),
        [WS_METHODS.pullRequestsActivity]: (input) =>
          withPullRequestViewer(input, pullRequests.activity(input)),
        [WS_METHODS.pullRequestsReviewGuide]: (input) =>
          withPullRequestViewer(input, reviewGuides.get(input)),
        [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
          withPullRequestViewer(input, reviewGuides.generate(input)),
        [WS_METHODS.pullRequestsThreadComments]: (input) =>
          withPullRequestViewer(input, pullRequests.threadComments(input)),
        [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
          withPullRequestViewer(input, pullRequests.diffFileContents(input)),
        [WS_METHODS.pullRequestsFilesViewed]: (input) =>
          withPullRequestViewer(input, pullRequests.filesViewed(input)),
        [WS_METHODS.pullRequestsSetFilesViewed]: (input) =>
          withPullRequestViewer(input, pullRequests.setFilesViewed(input)),
        [WS_METHODS.pullRequestsRunAction]: (input) =>
          withPullRequestViewer(input, pullRequests.runAction(input)).pipe(
            Effect.tap(() =>
              resolvePullRequestSyncKey(input).pipe(
                Effect.flatMap((key) =>
                  key === null ? Effect.void : pullRequestSync.requestSync(key),
                ),
              ),
            ),
          ),
        [WS_METHODS.pullRequestsUpdate]: (input) =>
          withPullRequestViewer(input, pullRequests.update(input)),
        [WS_METHODS.pullRequestsComment]: (input) =>
          withPullRequestViewer(input, pullRequests.comment(input)),
        [WS_METHODS.pullRequestsUpdateComment]: (input) =>
          withPullRequestViewer(input, pullRequests.updateComment(input)),
        [WS_METHODS.pullRequestsSubmitReview]: (input) =>
          withPullRequestViewer(input, pullRequests.submitReview(input)),
        [WS_METHODS.pullRequestsReplyToThread]: (input) =>
          withPullRequestViewer(input, pullRequests.replyToThread(input)),
        [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
          withPullRequestViewer(input, pullRequests.setThreadResolution(input)),
        [WS_METHODS.pullRequestsSetReaction]: (input) =>
          withPullRequestViewer(input, pullRequests.setReaction(input)),
        [WS_METHODS.pullRequestsReportState]: (input) => pullRequests.reportState(input),
        [WS_METHODS.pullRequestsInvalidate]: (input) =>
          pullRequests.invalidate(input, { notifyReaders: true }).pipe(
            // A reader asking for fresh host state also wants the thread badges it feeds to
            // catch up, including a merged link the sweep would otherwise never revisit.
            Effect.andThen(
              input.reference === undefined || input.filesViewedOnly === true
                ? Effect.void
                : resolvePullRequestSyncKey(input.reference).pipe(
                    Effect.flatMap((key) =>
                      key === null ? Effect.void : pullRequestSync.requestSync(key),
                    ),
                  ),
            ),
          ),
        [WS_METHODS.pullRequestsSubscribeRefreshes]: () => pullRequests.subscribeRefreshes,
        [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
          withPullRequestViewer(input, pullRequests.reviewerCandidates(input)),
        [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
          withPullRequestViewer(input, pullRequests.requestReviewers(input)),
        [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
          withPullRequestViewer(input, pullRequests.labelCandidates(input)),
        [WS_METHODS.pullRequestsSetLabels]: (input) =>
          withPullRequestViewer(input, pullRequests.setLabels(input)),
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          sourceControlRepositories.lookupRepository(input),
        [WS_METHODS.sourceControlCloneRepository]: (input) =>
          sourceControlRepositories.cloneRepository(input),
        [WS_METHODS.projectCloneStart]: (input) =>
          projectCloneTracker.start(input, {
            createProject: (project) =>
              projectService
                .create({
                  commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                  projectId: project.projectId,
                  title: project.title,
                  workspaceRoot: project.workspaceRoot,
                  createWorkspaceRootIfMissing: true,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationDispatchCommandError({
                        message: "Failed to create clone project.",
                        cause,
                      }),
                  ),
                ),
            onCloned: (project) =>
              repositoryIdentityResolver.resolve(project.workspaceRoot, { refresh: true }).pipe(
                Effect.andThen(
                  projectService.update({
                    commandId: CommandId.make(`project-clone-done:${project.projectId}`),
                    projectId: project.projectId,
                  }),
                ),
                Effect.andThen(refreshGitStatus(project.workspaceRoot)),
                Effect.ignoreCause({ log: true }),
              ),
          }),
        [WS_METHODS.projectsEnsureScratch]: () =>
          managedFolders.ensureScratchProject.pipe(
            Effect.mapError(
              (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
            ),
          ),
        [WS_METHODS.projectsCreateNew]: (input) =>
          managedFolders
            .createNamedProject(input)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
              ),
            ),
        [WS_METHODS.projectCloneCancel]: (input) =>
          projectCloneTracker.cancel(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.projectCloneRetry]: (input) =>
          projectCloneTracker.retry(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
        [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,
        [WS_METHODS.sourceControlPublishRepository]: (input) =>
          sourceControlRepositories.publishRepository(input).pipe(
            // A new remote can change the cached identity. Only the `cwd` entry
            // refreshes, so after a publish from a linked worktree the project
            // root entry waits for its TTL.
            Effect.tap(() => repositoryIdentityResolver.resolve(input.cwd, { refresh: true })),
            Effect.tap(() => refreshGitStatus(input.cwd)),
          ),
        [WS_METHODS.projectsSearchEntries]: (input) =>
          isWithinRegisteredWorkspace(input.cwd).pipe(
            Effect.flatMap((allowed) =>
              allowed
                ? workspaceEntries.search(input).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectSearchEntriesError({
                          cwd: input.cwd,
                          queryLength: input.query.length,
                          limit: input.limit,
                          ...projectEntriesFailureContext(cause),
                          cause,
                        }),
                    ),
                  )
                : Effect.fail(
                    new ProjectSearchEntriesError({
                      cwd: input.cwd,
                      queryLength: input.query.length,
                      limit: input.limit,
                      failure: "directory_list_failed",
                      detail:
                        "Workspace search target must be inside a registered project or active worktree.",
                      cause: new Error(
                        "Workspace search target must be inside a registered project or active worktree.",
                      ),
                    }),
                  ),
            ),
          ),
        [WS_METHODS.projectsSearchContents]: (input) =>
          isWithinRegisteredWorkspace(input.cwd).pipe(
            Effect.flatMap((allowed) =>
              allowed
                ? workspaceEntries.searchContents(input).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectSearchContentsError({
                          cwd: input.cwd,
                          queryLength: input.query.length,
                          limit: input.limit,
                          ...projectEntriesFailureContext(cause),
                          cause,
                        }),
                    ),
                  )
                : Effect.fail(
                    new ProjectSearchContentsError({
                      cwd: input.cwd,
                      queryLength: input.query.length,
                      limit: input.limit,
                      failure: "directory_list_failed",
                      detail:
                        "Workspace content search target must be inside a registered project or active worktree.",
                      cause: new Error(
                        "Workspace content search target must be inside a registered project or active worktree.",
                      ),
                    }),
                  ),
            ),
          ),
        [WS_METHODS.projectsListEntries]: (input) =>
          isWithinRegisteredWorkspace(input.cwd).pipe(
            Effect.flatMap((allowed) =>
              allowed
                ? workspaceEntries.list(input).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectListEntriesError({
                          ...input,
                          ...projectEntriesFailureContext(cause),
                          cause,
                        }),
                    ),
                  )
                : Effect.fail(
                    new ProjectListEntriesError({
                      ...input,
                      failure: "directory_list_failed",
                      detail:
                        "Workspace list target must be inside a registered project or active worktree.",
                      cause: new Error(
                        "Workspace list target must be inside a registered project or active worktree.",
                      ),
                    }),
                  ),
            ),
          ),
        [WS_METHODS.projectsReadFile]: (input) =>
          assertRegisteredWorkspaceReadTarget(input.cwd, input.relativePath).pipe(
            Effect.andThen(
              assertGuestAccess({
                cwd: input.cwd,
                operation: "read",
              }).pipe(
                Effect.andThen(
                  assertGuestAccess({
                    cwd: pathService.resolve(input.cwd, input.relativePath),
                    operation: "read",
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProjectReadFileError({
                      cwd: input.cwd,
                      relativePath: input.relativePath,
                      failure: "operation_failed",
                      operation: "read",
                      cause,
                    }),
                ),
              ),
            ),
            Effect.andThen(
              workspaceFileSystem.readFile(input).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectReadFileError({
                      ...input,
                      ...projectFileFailureContext(cause),
                      cause,
                    }),
                ),
              ),
            ),
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          assertRegisteredWorkspaceWriteCwd(input.cwd, input.relativePath).pipe(
            Effect.andThen(
              assertGuestAccess({
                cwd: input.cwd,
                operation: "write",
              }).pipe(
                Effect.andThen(
                  assertGuestAccess({
                    cwd: pathService.resolve(input.cwd, input.relativePath),
                    operation: "write",
                  }),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProjectWriteFileError({
                      cwd: input.cwd,
                      relativePath: input.relativePath,
                      failure: "operation_failed",
                      operation: "write-file",
                      cause,
                    }),
                ),
              ),
            ),
            Effect.andThen(
              workspaceFileSystem.writeFile(input).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectWriteFileError({
                      cwd: input.cwd,
                      relativePath: input.relativePath,
                      ...projectFileFailureContext(cause),
                      cause,
                    }),
                ),
              ),
            ),
          ),
        [WS_METHODS.projectsMutate]: guardedVcsAndProjectHandlers.projectsMutate,
        [WS_METHODS.shellOpenInEditor]: (input) => externalLauncher.launchEditor(input),
        [WS_METHODS.filesystemGetMetadata]: (input) => workspaceFileSystem.getMetadata(input),
        [WS_METHODS.filesystemBrowse]: (input) =>
          workspaceEntries.browse(input).pipe(
            Effect.mapError(
              (cause) =>
                new FilesystemBrowseError({
                  ...input,
                  ...filesystemBrowseFailureContext(cause),
                  cause,
                }),
            ),
          ),
        [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
        [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
        [WS_METHODS.agentSessionsScan]: () => agentSessionScanner.scan,
        [WS_METHODS.agentSessionsImport]: (input) =>
          agentSessionImporter.importRecentAgentThreads(input),
        [WS_METHODS.assetsCreateUrl]: (input) =>
          Effect.gen(function* () {
            const path = yield* Path.Path;
            // An absolute media path can be linked from a thread on another environment.
            if (
              input.resource._tag === "attachment" ||
              input.resource._tag === "native-app-icon" ||
              input.resource._tag === "tool-output-image" ||
              // GitHub media names the repository it authenticates through itself.
              input.resource._tag === "github-media" ||
              (input.resource._tag === "media-file" && path.isAbsolute(input.resource.path))
            ) {
              return yield* issueAssetUrl({ resource: input.resource });
            }
            if (input.resource._tag === "draft-workspace-file") {
              // A project draft names its workspace directly; there is no
              // thread to resolve one from.
              return yield* issueAssetUrl({
                resource: input.resource,
                workspaceRoot: input.resource.cwd,
              });
            }
            if (input.resource._tag === "project-favicon") {
              const project = yield* projectStore
                .findActiveByWorkspaceRoot(input.resource.cwd)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: input.resource,
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(project)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: input.resource,
                });
              }
              // A cloned project exists before its files do. Clients ask again
              // when the clone lands (see createProjectFaviconUrlAtomFamily).
              const clone = yield* projectCloneTracker.get(project.value.projectId);
              return yield* issueAssetUrl({
                resource: input.resource,
                ...(project.value.faviconPath
                  ? { projectFaviconPath: project.value.faviconPath }
                  : {}),
                projectCheckoutPending:
                  clone !== null &&
                  clone.phase !== "done" &&
                  clone.destinationPath === project.value.workspaceRoot,
              });
            }
            const thread = yield* threadManagement
              .getThreadRecords(input.resource.threadId, [])
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              );
            const project = yield* projectService.getById(thread.thread.projectId).pipe(
              Effect.mapError(
                (cause) =>
                  new AssetWorkspaceContextResolutionError({
                    resource: input.resource,
                    cause,
                  }),
              ),
            );
            if (Option.isNone(project)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: input.resource,
              });
            }
            return yield* issueAssetUrl({
              resource: input.resource,
              workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot,
            });
          }),
        [WS_METHODS.assetsPersistChatAttachments]: (input) =>
          persistChatAttachments(input).pipe(Effect.map((attachments) => ({ attachments }))),
        [WS_METHODS.subscribeVcsStatus]: (input) =>
          vcsStatusBroadcaster.streamStatus(input, {
            automaticRemoteRefreshInterval: automaticGitFetchInterval,
          }),
        [WS_METHODS.subscribeWorktreeSetup]: (input) => worktreeSetupTracker.stream(input.threadId),
        [WS_METHODS.worktreeSetupCancel]: (input) =>
          worktreeSetupTracker
            .cancel(input.threadId)
            .pipe(Effect.map((cancelled) => ({ cancelled }))),
        [WS_METHODS.vcsRefreshStatus]: (input) => vcsStatusBroadcaster.refreshStatus(input.cwd),
        [WS_METHODS.vcsPull]: guardedVcsAndProjectHandlers.vcsPull,
        [WS_METHODS.gitRunStackedAction]: (input) =>
          Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
            assertGuestAccess({
              cwd: input.cwd,
              ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
              operation: "write",
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new GitManagerError({
                    operation: "runStackedAction",
                    cwd: input.cwd,
                    detail: cause.message,
                  }),
              ),
              Effect.andThen(
                gitWorkflow.runStackedAction(input, {
                  actionId: input.actionId,
                  progressReporter: {
                    publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                  },
                }),
              ),
              Effect.matchCauseEffect({
                onFailure: (cause) => Queue.failCause(queue, cause),
                onSuccess: (result) =>
                  (input.threadId === undefined
                    ? Effect.void
                    : linkCreatedPullRequest({
                        threadId: input.threadId,
                        result,
                        commandId: serverCommandId("pr-created-link"),
                      }).pipe(
                        Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                        Effect.provideService(ProjectService.ProjectService, projectService),
                      )
                  ).pipe(
                    Effect.andThen(
                      refreshPushedPullRequests(input, result).pipe(
                        Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                        Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
                        Effect.provideService(PullRequestService.PullRequestService, pullRequests),
                      ),
                    ),
                    Effect.andThen(refreshGitStatus(input.cwd)),
                    Effect.andThen(Queue.end(queue).pipe(Effect.asVoid)),
                  ),
              }),
            ),
          ),
        [WS_METHODS.gitResolvePullRequest]: (input) => gitWorkflow.resolvePullRequest(input),
        [WS_METHODS.gitPreparePullRequestThread]: (input) =>
          gitWorkflow
            .preparePullRequestThread(input)
            .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
        [WS_METHODS.vcsListRefs]: (input) => gitWorkflow.listRefs(input),
        [WS_METHODS.vcsCreateWorktree]: guardedVcsAndProjectHandlers.vcsCreateWorktree,
        [WS_METHODS.vcsRemoveWorktree]: guardedVcsAndProjectHandlers.vcsRemoveWorktree,
        [WS_METHODS.vcsCreateRef]: guardedVcsAndProjectHandlers.vcsCreateRef,
        [WS_METHODS.vcsSwitchRef]: guardedVcsAndProjectHandlers.vcsSwitchRef,
        [WS_METHODS.vcsInit]: (input) =>
          vcsProvisioning.initRepository(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
        [WS_METHODS.reviewGetDiffPreview]: (input) => review.getDiffPreview(input),
        [WS_METHODS.reviewGetDiffFileContents]: (input) => review.getDiffFileContents(input),
        [WS_METHODS.terminalOpen]: (input) => {
          const targetCwd = input.worktreePath ?? input.cwd;
          const key = terminalMapKey(input.threadId, input.terminalId);
          return assertGuestAccess({
            cwd: targetCwd,
            threadId: ThreadId.make(input.threadId),
            operation: "write",
          }).pipe(
            Effect.andThen(
              input.worktreePath
                ? assertGuestAccess({ cwd: input.cwd, operation: "write" })
                : Effect.void,
            ),
            Effect.mapError((cause) => new TerminalCwdStatError({ cwd: targetCwd, cause })),
            Effect.andThen(terminalManager.open(input)),
            Effect.tap(() =>
              Effect.sync(() => {
                terminalTargetCwds.set(key, targetCwd);
              }),
            ),
          );
        },
        [WS_METHODS.terminalAttach]: (input) =>
          makeBoundedTerminalStream<TerminalAttachStreamEvent, TerminalError>((listener) =>
            terminalManager.attachStream(input, listener),
          ),
        [WS_METHODS.terminalWrite]: (input) => {
          const terminalId = input.terminalId ?? "default";
          const key = terminalMapKey(input.threadId, terminalId);
          return assertGuestAccess({
            threadId: ThreadId.make(input.threadId),
            terminalKey: key,
            operation: "write",
          }).pipe(
            Effect.mapError(
              (cause) =>
                new TerminalWriteError({
                  threadId: input.threadId,
                  terminalId,
                  terminalPid: 0,
                  cause,
                }),
            ),
            Effect.andThen(terminalManager.write(input)),
          );
        },
        [WS_METHODS.terminalResize]: (input) => terminalManager.resize(input),
        [WS_METHODS.terminalClear]: (input) => terminalManager.clear(input),
        [WS_METHODS.terminalRestart]: (input) => {
          const targetCwd = input.worktreePath ?? input.cwd;
          const key = terminalMapKey(input.threadId, input.terminalId);
          return assertGuestAccess({
            cwd: targetCwd,
            threadId: ThreadId.make(input.threadId),
            terminalKey: key,
            operation: "write",
          }).pipe(
            Effect.mapError((cause) => new TerminalCwdStatError({ cwd: targetCwd, cause })),
            Effect.andThen(terminalManager.restart(input)),
            Effect.tap(() =>
              Effect.sync(() => {
                terminalTargetCwds.set(key, targetCwd);
              }),
            ),
          );
        },
        [WS_METHODS.terminalClose]: (input) =>
          terminalManager.close(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                terminalTargetCwds.delete(terminalMapKey(input.threadId, input.terminalId));
              }),
            ),
          ),
        [WS_METHODS.terminalObserve]: (input) =>
          makeBoundedTerminalStream<TerminalAttachStreamEvent, TerminalError>((listener) =>
            terminalManager.observeStream(input, listener),
          ),
        [WS_METHODS.subscribeTerminalEvents]: (_input) =>
          makeBoundedTerminalStream<TerminalEvent, never>((listener) =>
            terminalManager.subscribe(listener),
          ),
        [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
          makeBoundedTerminalStream<TerminalMetadataStreamEvent, never>((listener) =>
            terminalManager.subscribeMetadata(listener),
          ),
        [WS_METHODS.previewOpen]: (input) => previewManager.open(input),
        [WS_METHODS.previewNavigate]: (input) => previewManager.navigate(input),
        [WS_METHODS.previewResize]: (input) => previewManager.resize(input),
        [WS_METHODS.previewAdjust]: (input) => previewManager.adjust(input),
        [WS_METHODS.previewRefresh]: (input) => previewManager.refresh(input),
        [WS_METHODS.previewClose]: (input) => previewManager.close(input),
        [WS_METHODS.previewList]: (input) => previewManager.list(input),
        [WS_METHODS.previewClearProfile]: (input) => serverBrowser.clearProfile(input.profileId),
        [WS_METHODS.previewReportProfiles]: (input) => serverBrowser.reportProfiles(input),
        [WS_METHODS.previewReportStatus]: (input) => previewManager.reportStatus(input),
        [WS_METHODS.subscribePreviewEvents]: (_input) => previewManager.events,
        [WS_METHODS.deviceConfigure]: (input) => deviceService.configure(input),
        [WS_METHODS.deviceTestHost]: (input) => deviceService.testHost(input),
        [WS_METHODS.deviceList]: (input) =>
          input.inspectOnly && !input.updateTool
            ? deviceService.inspect
            : authorizeEffect(
                requiredScopeForDeviceList(input),
                input.updateTool
                  ? deviceService.updateTool(input.updateTool)
                  : input.retryHostId
                    ? deviceService.retryHost(input.retryHostId)
                    : deviceService.list,
              ),
        [WS_METHODS.deviceOpen]: (input) => deviceService.open(input),
        [WS_METHODS.deviceClose]: (input) => deviceService.close(input),
        [WS_METHODS.deviceShutdown]: (input) => deviceService.shutdown(input),
        [WS_METHODS.deviceDetail]: (input) => deviceService.detail(input),
        [WS_METHODS.deviceAction]: (input) => deviceService.action(input),
        [WS_METHODS.subscribeDeviceState]: (_input) => DeviceService.stateStream(deviceService),
        [WS_METHODS.subscribeDiscoveredLocalServers]: (input) =>
          Stream.callback<DiscoveredLocalServerList>((queue) =>
            Effect.gen(function* () {
              const configuredUrls = input.configuredUrls ?? [];
              yield* portDiscovery.retain;
              const initial = yield* portDiscovery.scan(configuredUrls);
              const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
              yield* Queue.offer(queue, {
                servers: initial,
                scannedAt: initialScannedAt,
                configuredUrlProbing: true,
              });
              yield* portDiscovery.subscribe(
                { configuredUrls, initialSnapshot: initial },
                (servers) =>
                  Effect.gen(function* () {
                    const scannedAt = DateTime.formatIso(yield* DateTime.now);
                    yield* Queue.offer(queue, {
                      servers,
                      scannedAt,
                      configuredUrlProbing: true,
                    });
                  }),
              );
            }),
          ),
        [WS_METHODS.subscribeServerConfig]: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const usageLimitsCommand = input.usageLimitsCommand === true;
              const config = yield* loadServerConfig({ usageLimitsCommand });
              const keybindingsUpdates = keybindings.streamChanges.pipe(
                Stream.map((event) => ({
                  version: 1 as const,
                  type: "keybindingsUpdated" as const,
                  payload: {
                    keybindings: event.keybindings,
                    issues: event.issues,
                  },
                })),
              );
              const providerStatuses = Stream.zipLatestWith(
                // The registry stream carries changes only. Seed it with the current
                // providers so a source refresh that lands before any provider change
                // still pairs up and reaches the client.
                Stream.concat(
                  Stream.fromEffect(providerRegistry.getProviders),
                  providerRegistry.streamChanges,
                ),
                usageLimitSources.streamChanges.pipe(
                  // Quota updates already have their own stream. Republish the model
                  // catalog only when the set of providers offered the command changes.
                  Stream.changesWith(
                    usageLimitsCommand ? sameUsageLimitCommandCoverage : () => true,
                  ),
                ),
                (providers, sources) =>
                  usageLimitsCommand ? withUsageLimitsCommands(providers, sources) : providers,
              ).pipe(
                // Probed inference servers ride the same event, like the providers they serve.
                (providerUpdates) =>
                  Stream.zipLatestWith(
                    providerUpdates,
                    inferenceServers.streamChanges,
                    (providers, servers) => ({ providers, inferenceServers: servers }),
                  ),
                // Both sides replay their current value, so the first pairing normally
                // repeats the snapshot the client already holds. Compare against that
                // snapshot rather than dropping blindly: a refresh that landed between
                // the snapshot and the subscription still goes out.
                (updates) =>
                  Stream.concat(
                    rpcInitialItems([
                      {
                        providers: config.providers,
                        inferenceServers: config.inferenceServers ?? [],
                      },
                    ]),
                    updates,
                  ),
                Stream.changesWith(
                  (previous, next) => JSON.stringify(previous) === JSON.stringify(next),
                ),
                Stream.drop(1),
                Stream.map((payload) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload,
                })),
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
              );
              // The only source of published themes: the stream emits the
              // current set before any change, so the snapshot carrying it too
              // would just send every client the same array twice per connect.
              // Gated on the subscriber's capability flag because an
              // already-shipped client decodes this stream against the old
              // event union and its whole config subscription dies on an
              // unknown member.
              const environmentThemeUpdates =
                input.environmentThemes === true
                  ? environmentTheme.streamChanges.pipe(
                      Stream.map((themes) => ({
                        version: 1 as const,
                        type: "environmentThemesUpdated" as const,
                        payload: { themes },
                      })),
                    )
                  : Stream.empty;
              const usageLimitSourceUpdates =
                input.usageLimitSources === true
                  ? usageLimitSources.streamChanges.pipe(
                      Stream.map((sources) => ({
                        version: 1 as const,
                        type: "usageLimitSourcesUpdated" as const,
                        payload: { sources },
                      })),
                    )
                  : Stream.empty;
              const settingsUpdates = serverSettings.streamChanges.pipe(
                Stream.map((settings) => ServerSettings.redactServerSettingsForClient(settings)),
                Stream.map((settings) => ({
                  version: 1 as const,
                  type: "settingsUpdated" as const,
                  payload: { settings },
                })),
              );

              const liveUpdates = Stream.merge(
                keybindingsUpdates,
                Stream.merge(
                  providerStatuses,
                  Stream.merge(
                    settingsUpdates,
                    Stream.merge(environmentThemeUpdates, usageLimitSourceUpdates),
                  ),
                ),
              );

              return Stream.concat(
                rpcInitialItems([{ version: 1 as const, type: "snapshot" as const, config }]),
                withLateEditorConfig(config, liveUpdates, externalLauncher),
              );
            }),
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const liveBuffer = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
              yield* Effect.forkScoped(
                lifecycleEvents.stream.pipe(
                  Stream.runForEach((event) => Queue.offer(liveBuffer, event)),
                ),
                { startImmediately: true },
              );
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = Stream.fromQueue(liveBuffer).pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(rpcInitialItems(snapshotEvents), liveEvents);
            }),
          ),
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const initialSnapshot = yield* loadAuthAccessSnapshot();
              const revisionRef = yield* Ref.make(1);
              const accessChanges: Stream.Stream<
                PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
              > = Stream.merge(bootstrapCredentials.streamChanges, sessions.streamChanges);

              const liveEvents: Stream.Stream<AuthAccessStreamEvent> = accessChanges.pipe(
                Stream.mapEffect((change) =>
                  Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                    Effect.map((revision) =>
                      toAuthAccessStreamEvent(change, revision, currentSessionId),
                    ),
                  ),
                ),
              );

              return Stream.concat(
                rpcInitialItems([
                  {
                    version: 1 as const,
                    revision: 1,
                    type: "snapshot" as const,
                    payload: initialSnapshot,
                  },
                ]),
                liveEvents,
              );
            }),
          ),
        [WS_METHODS.subscribeBackgroundPolicy]: (_input) =>
          Stream.unwrap(
            Effect.map(backgroundPolicy.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
        [WS_METHODS.subscribeResourceTelemetry]: (_input) =>
          Stream.unwrap(
            Effect.map(resourceTelemetry.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
      });
      return Layer.merge(
        ServerWsCoreRpcGroup.toLayer(coreHandlers),
        ServerWsWorkspaceRpcGroup.toLayer(workspaceHandlers),
      );
    }),
  );

/**
 * Handlers for the Board, Board sync and Local models. They are their own layer because one
 * `toLayer` over every RPC is more than the type checker will instantiate (see
 * `WsWorkshopRpcGroup`).
 */
export const layerWsWorkshopRpc = (session: EnvironmentAuth.AuthenticatedSession) =>
  ServerWsWorkshopRpcGroup.toLayer(
    Effect.gen(function* () {
      const isHostOwner = session.scopes.includes(AuthAccessWriteScope);
      const requireHostOwner = (action: string) =>
        isHostOwner
          ? Effect.void
          : Effect.fail(
              new CoworkError({
                code: "access_denied",
                message: `Only the host owner can ${action}.`,
              }),
            );
      const requireMorningBriefHostOwner = (action: string) =>
        isHostOwner
          ? Effect.void
          : Effect.fail(
              new MorningBriefError({
                code: "access_denied",
                message: `Only the host owner can ${action}.`,
              }),
            );
      const agentBoard = yield* AgentBoard.AgentBoardService;
      const alsteadBoardSync = yield* AlsteadBoardSync.AlsteadBoardSync;
      const localModels = yield* LocalModels.LocalModels;
      const morningBrief = yield* MorningBriefService.MorningBriefService;
      const securityScan = yield* SecurityScanService.SecurityScanService;
      const cowork = yield* CoworkService.CoworkService;
      const persistentOption = yield* Effect.serviceOption(
        PersistentModeService.PersistentModeService,
      );
      const requirePersistentService: Effect.Effect<
        PersistentModeService.PersistentModeService["Service"],
        PersistentModeError
      > = Option.isSome(persistentOption)
        ? Effect.succeed(persistentOption.value)
        : Effect.fail(
            new PersistentModeError({
              code: "internal_error",
              message: "PersistentModeService is not initialized on this server.",
            }),
          );
      const haloOption = yield* Effect.serviceOption(HaloService.HaloService);
      const requireHaloService: Effect.Effect<HaloService.HaloServiceShape, HaloError> =
        Option.isSome(haloOption)
          ? Effect.succeed(haloOption.value)
          : Effect.fail(
              new HaloError({
                code: "helper_unavailable",
                message: "HALO service is not initialized on this server.",
              }),
            );
      const requireHaloHostOwner = (action: string) =>
        isHostOwner
          ? Effect.void
          : Effect.fail(
              new HaloError({
                code: "permission_denied",
                message: `Only the host owner can ${action}.`,
              }),
            );
      const serverSettingsOption = yield* Effect.serviceOption(
        ServerSettings.ServerSettingsService,
      );
      const withServerSettings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Option.isSome(serverSettingsOption)
          ? Effect.provideService(
              effect,
              ServerSettings.ServerSettingsService,
              serverSettingsOption.value,
            )
          : effect;
      const readServerWatchlist = Option.isSome(serverSettingsOption)
        ? serverSettingsOption.value.getSettings.pipe(
            Effect.map((settings) => settings.securityScanWatchlist),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          )
        : Effect.succeed([] as ReadonlyArray<string>);
      const projects = yield* ProjectStore.ProjectStoreV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const sessionStoreOption = yield* Effect.serviceOption(SessionStore.SessionStore);
      const localComputeTelemetry = yield* LocalComputeTelemetry.LocalComputeTelemetry;
      const nodeCapacityOption = yield* Effect.serviceOption(
        NodeCapacityService.NodeCapacityService,
      );
      const lanSyncOption = yield* Effect.serviceOption(LanModelSync.LanModelSync);
      const requireLanSync: Effect.Effect<
        LanModelSync.LanModelSync["Service"],
        ComputeClusterError
      > = Option.isSome(lanSyncOption)
        ? Effect.succeed(lanSyncOption.value)
        : Effect.fail(
            new ComputeClusterError({
              code: "unavailable",
              message: "LAN model sync is not initialized on this server.",
            }),
          );
      const overnightLauncherOption = yield* Effect.serviceOption(
        OvernightLauncher.OvernightLauncher,
      );
      const requireOvernightLauncher: Effect.Effect<
        OvernightLauncher.OvernightLauncher["Service"],
        PersistentModeError
      > = Option.isSome(overnightLauncherOption)
        ? Effect.succeed(overnightLauncherOption.value)
        : Effect.fail(
            new PersistentModeError({
              code: "internal_error",
              message: "OvernightLauncher is not initialized on this server.",
            }),
          );
      const appStudioOption = yield* Effect.serviceOption(AppStudioStore.AppStudioStore);
      const requireAppStudio: Effect.Effect<
        AppStudioStore.AppStudioStore["Service"],
        AppStudioError
      > = Option.isSome(appStudioOption)
        ? Effect.succeed(appStudioOption.value)
        : Effect.fail(
            new AppStudioError({
              code: "unavailable",
              message: "App Studio is not initialized on this server.",
            }),
          );
      const compareOption = yield* Effect.serviceOption(
        CompareSessionService.CompareSessionService,
      );
      const requireCompareSession: Effect.Effect<
        CompareSessionService.CompareSessionService["Service"],
        CompareModelsError
      > = Option.isSome(compareOption)
        ? Effect.succeed(compareOption.value)
        : Effect.fail(
            new CompareModelsError({
              code: "unavailable",
              message: "Compare Models is not initialized on this server.",
            }),
          );
      const swarmOption = yield* Effect.serviceOption(SwarmService.SwarmService);
      const requireSwarmService: Effect.Effect<SwarmService.SwarmService["Service"], SwarmError> =
        Option.isSome(swarmOption)
          ? Effect.succeed(swarmOption.value)
          : Effect.fail(
              new SwarmError({
                code: "unavailable",
                message: "Swarm Mode is not initialized on this server.",
              }),
            );
      const memoryHubOption = yield* Effect.serviceOption(MemoryHubService.MemoryHubService);
      const requireMemoryHub: Effect.Effect<
        MemoryHubService.MemoryHubServiceShape,
        MemoryHubError
      > = Option.isSome(memoryHubOption)
        ? Effect.succeed(memoryHubOption.value)
        : Effect.fail(
            new MemoryHubError({
              code: "unavailable",
              message: "Memory Hub is not initialized on this server.",
            }),
          );

      const resolveGuestBoundPrincipalId = (input: {
        readonly ownerHandle: string;
        readonly agentId: string;
      }): Effect.Effect<string | undefined> =>
        Option.isNone(sessionStoreOption)
          ? Effect.succeed(undefined)
          : Effect.suspend(() => sessionStoreOption.value.listActive()).pipe(
              Effect.map((activeSessions) => {
                const ownerNorm = normalizeHandle(input.ownerHandle);
                const agentRaw = input.agentId.trim();
                const agentNorm = normalizeHandle(agentRaw);
                const candidates = activeSessions.filter((candidate) => {
                  if (candidate.scopes.includes(AuthAccessWriteScope)) return false;
                  if (candidate.sessionId === agentRaw) return true;
                  const subjectNorm = candidate.subject.trim()
                    ? normalizeHandle(candidate.subject)
                    : "";
                  const labelNorm = candidate.client.label?.trim()
                    ? normalizeHandle(candidate.client.label)
                    : "";
                  return (
                    (subjectNorm.length > 0 &&
                      (subjectNorm === ownerNorm || subjectNorm === agentNorm)) ||
                    (labelNorm.length > 0 && (labelNorm === ownerNorm || labelNorm === agentNorm))
                  );
                });
                return candidates.length === 1 ? candidates[0]!.sessionId : undefined;
              }),
              Effect.catchCause(() => Effect.succeed(undefined)),
            );

      const callerHandleNorms = new Set<string>([normalizeHandle(session.sessionId)]);
      if (session.subject.trim().length > 0) {
        callerHandleNorms.add(normalizeHandle(session.subject));
      }

      const assertRegisteredScanCwd = (cwd: string) =>
        Effect.gen(function* () {
          const [projectShells, threadSnapshot] = yield* Effect.all([
            projects.listShells().pipe(Effect.orElseSucceed(() => [])),
            threadManagement.readShellSnapshot({ location: "active" }).pipe(
              Effect.flatten,
              Effect.orElseSucceed(() => null),
            ),
          ]);
          const allowedRoots: string[] = [];
          for (const project of projectShells) {
            if (project.workspaceRoot) allowedRoots.push(project.workspaceRoot);
          }
          for (const thread of threadSnapshot?.threads ?? []) {
            if (thread.worktreePath) allowedRoots.push(thread.worktreePath);
          }
          const allowed = yield* Effect.promise(() =>
            SecurityScanService.isCwdWithinAllowedRoots(cwd, allowedRoots),
          );
          if (!allowed) {
            return yield* new SecurityScanError({
              code: "forbidden_cwd",
              message:
                "Security scan target must be inside a registered project or active worktree.",
            });
          }
        });

      const assertRegisteredCoworkCwd = (cwd: string) =>
        assertRegisteredScanCwd(cwd).pipe(
          Effect.mapError(
            () =>
              new CoworkError({
                code: "forbidden_cwd",
                message: "Co-Work target must be inside a registered project or active worktree.",
              }),
          ),
        );

      return ServerWsWorkshopRpcGroup.of({
        [WS_METHODS.agentBoardSubscribe]: (_input) => agentBoard.subscribe(),
        [WS_METHODS.agentBoardMutate]: (input) => agentBoard.mutate(input),
        [WS_METHODS.alsteadBoardSyncStatus]: (_input) => alsteadBoardSync.status(),
        [WS_METHODS.alsteadBoardSyncConfigure]: (input) => alsteadBoardSync.configure(input),
        [WS_METHODS.alsteadBoardSyncClear]: (_input) => alsteadBoardSync.clear(),
        [WS_METHODS.alsteadBoardSyncDecide]: (input) => alsteadBoardSync.decide(input),
        [WS_METHODS.localModelsScan]: (_input) => localModels.scan,
        [WS_METHODS.localModelsSetupOllama]: (_input) => localModels.setupOllama,
        [WS_METHODS.localModelsPull]: (input) => localModels.pull(input.tag),
        [WS_METHODS.localModelsCancelPull]: (input) =>
          Effect.gen(function* () {
            const cancelledLocal = yield* localModels.cancelPull(input.tag);
            const cancelledPeer = Option.isSome(lanSyncOption)
              ? yield* lanSyncOption.value.cancelPull(input.tag)
              : false;
            return { tag: input.tag, cancelled: cancelledLocal || cancelledPeer };
          }),
        [WS_METHODS.localModelsPullStatus]: (_input) => localModels.pullStatus,
        [WS_METHODS.localModelsCheck]: (input) => localModels.check(input.tag),
        [WS_METHODS.localModelsTrending]: (input) => localModels.trending(input),
        [WS_METHODS.localModelsIssueLanSyncToken]: (input) =>
          requireLanSync.pipe(Effect.flatMap((svc) => svc.issueLanSyncToken(input.tag))),
        [WS_METHODS.localModelsPullFromPeer]: (input) =>
          requireLanSync.pipe(Effect.flatMap((svc) => svc.pullFromPeer(input))),
        [WS_METHODS.localModelsGetPeerPullStatus]: (input) =>
          requireLanSync.pipe(Effect.flatMap((svc) => svc.getPeerPullStatus(input))),
        [MORNING_BRIEF_WS_METHODS.morningBriefGetLatest]: (_input) =>
          morningBrief.getLatest().pipe(
            Effect.map((state) =>
              isHostOwner
                ? state
                : {
                    policy: state.policy,
                    // Never expose host escalations, private project pulses, or other guests'
                    // worktrees to non-owner callers.
                    latest: null,
                  },
            ),
          ),
        [MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow]: (input) =>
          requireMorningBriefHostOwner("generate the host Morning Brief").pipe(
            Effect.andThen(morningBrief.generateNow(input)),
          ),
        [MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy]: (input) =>
          requireMorningBriefHostOwner("update the host Morning Brief policy").pipe(
            Effect.andThen(morningBrief.updatePolicy(input)),
          ),
        [MORNING_BRIEF_WS_METHODS.morningBriefDismiss]: (input) =>
          requireMorningBriefHostOwner("dismiss the host Morning Brief").pipe(
            Effect.andThen(morningBrief.dismiss(input)),
          ),
        [PERSISTENT_WS_METHODS.persistentGetCapabilities]: (_input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.getCapabilities)),
        [PERSISTENT_WS_METHODS.persistentListSessions]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.listSessions(input))),
        [PERSISTENT_WS_METHODS.persistentGetSession]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.getSession(input.sessionId))),
        [PERSISTENT_WS_METHODS.persistentReadArtifact]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.readArtifact(input))),
        [PERSISTENT_WS_METHODS.persistentCreateSession]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.createSession(input))),
        [PERSISTENT_WS_METHODS.persistentPauseSession]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.pauseSession(input.sessionId))),
        [PERSISTENT_WS_METHODS.persistentResumeSession]: (input) =>
          requirePersistentService.pipe(
            Effect.flatMap((svc) => svc.resumeSession(input.sessionId)),
          ),
        [PERSISTENT_WS_METHODS.persistentCancelSession]: (input) =>
          requirePersistentService.pipe(
            Effect.flatMap((svc) => svc.cancelSession(input.sessionId)),
          ),
        [PERSISTENT_WS_METHODS.persistentSteerSession]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.steerSession(input))),
        [PERSISTENT_WS_METHODS.persistentExtendDeadline]: (input) =>
          requirePersistentService.pipe(Effect.flatMap((svc) => svc.extendDeadline(input))),
        [PERSISTENT_WS_METHODS.persistentLaunchOvernight]: (input) =>
          requireOvernightLauncher.pipe(Effect.flatMap((svc) => svc.launchOvernight(input))),
        [SECURITY_SCAN_WS_METHODS.securityScanRun]: (input) =>
          assertRegisteredScanCwd(input.cwd).pipe(
            Effect.andThen(readServerWatchlist),
            Effect.flatMap((serverWatchlist) => {
              const mergedKeywords =
                serverWatchlist.length > 0
                  ? [...serverWatchlist, ...(input.customKeywords ?? [])]
                  : input.customKeywords;
              return securityScan.run({
                ...input,
                ...(mergedKeywords !== undefined ? { customKeywords: mergedKeywords } : {}),
              });
            }),
          ),
        [SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore]: (input) =>
          assertRegisteredScanCwd(input.cwd).pipe(
            Effect.andThen(securityScan.unstageAndIgnore(input)),
          ),
        [SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding]: (input) =>
          assertRegisteredScanCwd(input.cwd).pipe(
            Effect.andThen(securityScan.allowlistFinding(input)),
          ),
        [COWORK_WS_METHODS.coworkListPolicies]: (_input) =>
          cowork.listPolicies().pipe(
            Effect.map((policies) =>
              isHostOwner
                ? policies
                : policies
                    .filter(
                      (policy) =>
                        policy.accessTier !== "L0" &&
                        (policy.allowedHandles.length === 0 ||
                          policy.allowedHandles.some((allowed) =>
                            callerHandleNorms.has(normalizeHandle(allowed)),
                          )),
                    )
                    .map((policy) => ({
                      ...policy,
                      // Never expose host filesystem paths or other tenants' allowlist handles to non-owner callers.
                      projectCwd: "",
                      allowedHandles: [],
                    })),
            ),
          ),
        [COWORK_WS_METHODS.coworkUpsertPolicy]: (input) =>
          requireHostOwner("modify Co-Work project policies").pipe(
            Effect.andThen(assertRegisteredCoworkCwd(input.projectCwd)),
            Effect.andThen(cowork.upsertPolicy(input)),
          ),
        [COWORK_WS_METHODS.coworkListGuestSessions]: (input) =>
          cowork
            .listGuestSessions(input)
            .pipe(
              Effect.map((guestSessions) =>
                isHostOwner
                  ? guestSessions
                  : guestSessions.filter(
                      (guestSession) => guestSession.boundPrincipalId === session.sessionId,
                    ),
              ),
            ),
        [COWORK_WS_METHODS.coworkCreateGuestSession]: (input) =>
          requireHostOwner("create Co-Work guest sessions").pipe(
            Effect.andThen(assertRegisteredCoworkCwd(input.projectCwd)),
            Effect.andThen(resolveGuestBoundPrincipalId(input)),
            Effect.flatMap((boundPrincipalId) =>
              cowork.createGuestSession(
                input,
                boundPrincipalId !== undefined ? { boundPrincipalId } : undefined,
              ),
            ),
          ),
        [COWORK_WS_METHODS.coworkFreezeGuestSession]: (input) =>
          requireHostOwner("freeze Co-Work guest sessions").pipe(
            Effect.andThen(cowork.freezeGuestSession(input)),
          ),
        [COWORK_WS_METHODS.coworkRevokeGuestSession]: (input) =>
          requireHostOwner("revoke Co-Work guest sessions").pipe(
            Effect.andThen(cowork.revokeGuestSession(input)),
          ),
        [COWORK_WS_METHODS.coworkQuery]: (input) =>
          assertRegisteredCoworkCwd(input.projectCwd).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const callerLabel = session.subject.trim() || undefined;
                const hopToken =
                  CoworkService.extractHopTokenFromCallerAgentId(input.callerAgentId) ??
                  cowork.resolveActiveHopToken?.(session.sessionId, callerLabel);
                return withServerSettings(
                  cowork.query(input, {
                    authenticatedCallerId: session.sessionId,
                    ...(callerLabel !== undefined ? { authenticatedCallerLabel: callerLabel } : {}),
                    isHostOwner,
                    ...(hopToken !== undefined ? { hopToken } : {}),
                  }),
                );
              }),
            ),
          ),
        [COWORK_WS_METHODS.coworkListEscalations]: (input) =>
          requireHostOwner("list Co-Work escalations").pipe(
            Effect.andThen(cowork.listEscalations(input)),
          ),
        [COWORK_WS_METHODS.coworkResolveEscalation]: (input) =>
          requireHostOwner("resolve Co-Work escalations").pipe(
            Effect.andThen(withServerSettings(cowork.resolveEscalation(input))),
          ),
        [HALO_WS_METHODS.haloGetState]: (_input) =>
          requireHaloService.pipe(
            Effect.flatMap((halo) => halo.getState),
            Effect.map((state) =>
              isHostOwner
                ? state
                : {
                    ...state,
                    helperPath: null,
                    lastError: null,
                    lease: null,
                    pendingApprovals: [],
                    activeGrants: [],
                    recentEvents: [],
                    workflows: [],
                    settings: { ...state.settings, customHandsOffApps: [] },
                  },
            ),
          ),
        [HALO_WS_METHODS.haloSetArmed]: (input) =>
          requireHaloHostOwner("arm or disarm HALO").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.setArmed(input)),
          ),
        [HALO_WS_METHODS.haloKill]: (input) =>
          requireHaloHostOwner("trigger HALO emergency kill").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.kill(input)),
          ),
        [HALO_WS_METHODS.haloUpdateSettings]: (input) =>
          requireHaloHostOwner("update HALO settings").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.updateSettings(input)),
          ),
        [HALO_WS_METHODS.haloCheckPermissions]: (_input) =>
          requireHaloHostOwner("check host HALO permissions").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.checkPermissions),
          ),
        [HALO_WS_METHODS.haloRequestPermission]: (input) =>
          requireHaloHostOwner("request macOS HALO permissions").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.requestPermission(input)),
          ),
        [HALO_WS_METHODS.haloRestartHelpers]: (_input) =>
          requireHaloHostOwner("restart HALO helpers").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.restartHelpers),
          ),
        [HALO_WS_METHODS.haloResolveApproval]: (input) =>
          requireHaloHostOwner("approve or deny HALO actions").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.resolveApproval(input)),
          ),
        [HALO_WS_METHODS.haloRevokeGrant]: (input) =>
          requireHaloHostOwner("revoke HALO grants").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.revokeGrant(input)),
          ),
        [HALO_WS_METHODS.haloClearAnnotations]: (_input) =>
          requireHaloHostOwner("clear HALO overlay annotations").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.clearAnnotations),
          ),
        [HALO_WS_METHODS.haloTestScreenshot]: (input) =>
          requireHaloHostOwner("capture a HALO test screenshot").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.testScreenshot(input)),
          ),
        [HALO_WS_METHODS.haloTestLocate]: (input) =>
          requireHaloHostOwner("test HALO semantic grounding").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.testLocate(input)),
          ),
        [HALO_WS_METHODS.haloLiveContext]: (_input) =>
          requireHaloHostOwner("read live HALO screen context").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.getLiveContext),
          ),
        [HALO_WS_METHODS.haloRunLocalProcedure]: (input) =>
          requireHaloHostOwner("run a HALO local procedure").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.runLocalProcedure(input)),
          ),
        [HALO_WS_METHODS.haloSaveWorkflow]: (input) =>
          requireHaloHostOwner("save a HALO workflow").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.saveWorkflow(input)),
          ),
        [HALO_WS_METHODS.haloDeleteWorkflow]: (input) =>
          requireHaloHostOwner("delete a HALO workflow").pipe(
            Effect.andThen(requireHaloService),
            Effect.flatMap((halo) => halo.deleteWorkflow(input)),
          ),
        [HALO_WS_METHODS.haloSubscribeState]: (_input) =>
          Option.isSome(haloOption)
            ? haloOption.value.stateStream.pipe(
                Stream.map((state) =>
                  isHostOwner
                    ? state
                    : {
                        ...state,
                        helperPath: null,
                        lastError: null,
                        lease: null,
                        pendingApprovals: [],
                        activeGrants: [],
                        recentEvents: [],
                        workflows: [],
                        settings: { ...state.settings, customHandsOffApps: [] },
                      },
                ),
              )
            : Stream.empty,
        [HALO_WS_METHODS.haloSubscribeOverlay]: (_input) =>
          !isHostOwner
            ? Stream.fail(rpcAuthorizationError(AuthAccessWriteScope))
            : Option.isSome(haloOption)
              ? haloOption.value.overlayStream
              : Stream.empty,
        [TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels]: (input) =>
          localComputeTelemetry.benchmarkLocalModels(input),
        [TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot]: (_input) =>
          Option.isSome(nodeCapacityOption)
            ? nodeCapacityOption.value.getCapacitySnapshot()
            : localComputeTelemetry.getSnapshot().pipe(
                Effect.map((telemetry) => ({
                  telemetry,
                  activeQueueDepth: 0,
                  queuedRequests: 0,
                  activeModelResidency: telemetry.loadedModels,
                })),
              ),
        [TASK_ROUTING_WS_METHODS.localComputeStartBenchmarkRun]: (input) =>
          localComputeTelemetry.startBenchmarkRun(input),
        [TASK_ROUTING_WS_METHODS.localComputeStopBenchmarkRun]: (input) =>
          localComputeTelemetry.stopBenchmarkRun(input),
        [TASK_ROUTING_WS_METHODS.localComputeResumeBenchmarkRun]: (input) =>
          localComputeTelemetry.resumeBenchmarkRun(input),
        [TASK_ROUTING_WS_METHODS.localComputeListBenchmarkHistory]: (input) =>
          localComputeTelemetry.listBenchmarkHistory(input),
        [APP_STUDIO_WS_METHODS.appStudioVerifyAndPublish]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.verifyAndPublish(input))),
        [APP_STUDIO_WS_METHODS.appStudioSaveApp]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.saveApp(input))),
        [APP_STUDIO_WS_METHODS.appStudioListApps]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.listApps(input))),
        [APP_STUDIO_WS_METHODS.appStudioGetApp]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.getApp(input))),
        [APP_STUDIO_WS_METHODS.appStudioUpdateAppText]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.updateAppText(input))),
        [APP_STUDIO_WS_METHODS.appStudioUpdateAppTheme]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.updateAppTheme(input))),
        [APP_STUDIO_WS_METHODS.appStudioRestoreVersion]: (input) =>
          requireAppStudio.pipe(Effect.flatMap((svc) => svc.restoreVersion(input))),
        [COMPARE_WS_METHODS.compareStart]: (input) =>
          requireCompareSession.pipe(Effect.flatMap((svc) => svc.start(input))),
        [COMPARE_WS_METHODS.compareSendFollowUp]: (input) =>
          requireCompareSession.pipe(Effect.flatMap((svc) => svc.sendFollowUp(input))),
        [COMPARE_WS_METHODS.compareSelectWinner]: (input) =>
          requireCompareSession.pipe(Effect.flatMap((svc) => svc.selectWinner(input))),
        [COMPARE_WS_METHODS.compareGetSession]: (input) =>
          requireCompareSession.pipe(Effect.flatMap((svc) => svc.getSession(input))),
        [SWARM_WS_METHODS.swarmRun]: (input) =>
          requireSwarmService.pipe(Effect.flatMap((svc) => svc.run(input))),
        [SWARM_WS_METHODS.swarmCancel]: (input) =>
          requireSwarmService.pipe(Effect.flatMap((svc) => svc.cancel(input))),
        [SWARM_WS_METHODS.swarmGetRun]: (input) =>
          requireSwarmService.pipe(Effect.flatMap((svc) => svc.getRun(input))),
        [SWARM_WS_METHODS.swarmListSaved]: (_input) =>
          requireSwarmService.pipe(
            Effect.flatMap((svc) => svc.listSaved()),
            Effect.map((presets) => ({ presets })),
          ),
        [SWARM_WS_METHODS.swarmSavePreset]: (input) =>
          requireSwarmService.pipe(Effect.flatMap((svc) => svc.savePreset(input))),
        [SWARM_WS_METHODS.swarmDeletePreset]: (input) =>
          requireSwarmService.pipe(Effect.flatMap((svc) => svc.deletePreset(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubGetOverview]: (_input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.getOverview())),
        [MEMORY_HUB_WS_METHODS.memoryHubListItems]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.listItems(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubUpsertItem]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.upsertItem(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubDeleteItem]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.deleteItem(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubConnectFolder]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.connectFolder(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubRemoveFolder]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.removeFolder(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubPreviewImport]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.previewImport(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubCommitImport]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.commitImport(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy]: (_input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.getConsentPolicy())),
        [MEMORY_HUB_WS_METHODS.memoryHubSetConsentPolicy]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.setConsentPolicy(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubCheckOutboundPrompt]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.checkOutboundPrompt(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubResolveConsent]: (input) =>
          input.decision === "always_allow_provider" &&
          !session.scopes.includes(AuthSettingsWriteScope)
            ? Effect.fail(rpcAuthorizationError(AuthSettingsWriteScope))
            : requireMemoryHub.pipe(Effect.flatMap((svc) => svc.resolveConsent(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubListEditProposals]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.listEditProposals(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubRecordEditSignal]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.recordEditSignal(input))),
        [MEMORY_HUB_WS_METHODS.memoryHubResolveEditProposal]: (input) =>
          requireMemoryHub.pipe(Effect.flatMap((svc) => svc.resolveEditProposal(input))),
      });
    }),
  );

const layerWsTaskRoutingRpc = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  localComputeTelemetry: LocalComputeTelemetry.LocalComputeTelemetry["Service"],
) => {
  const authorize = <A, E, R>(
    requiredScope: AuthEnvironmentScope,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
    currentSession.scopes.includes(requiredScope)
      ? effect
      : Effect.fail(rpcAuthorizationError(requiredScope));

  return WsTaskRoutingRpcGroup.toLayer(
    Effect.succeed(
      WsTaskRoutingRpcGroup.of({
        [TASK_ROUTING_WS_METHODS.localComputeGetTelemetry]: (_input) =>
          authorize(AuthOrchestrationReadScope, localComputeTelemetry.getSnapshot()),
        [TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy]: (input) =>
          authorize(AuthOrchestrationOperateScope, localComputeTelemetry.updatePolicy(input)),
        [TASK_ROUTING_WS_METHODS.localComputeRouteTask]: (input) =>
          authorize(AuthOrchestrationOperateScope, localComputeTelemetry.routeTask(input)),
        [TASK_ROUTING_WS_METHODS.localComputeSwitchModel]: (input) =>
          authorize(AuthOrchestrationOperateScope, localComputeTelemetry.switchLocalModel(input)),
        [TASK_ROUTING_WS_METHODS.localComputeUnloadModel]: (input) =>
          authorize(AuthOrchestrationOperateScope, localComputeTelemetry.unloadModel(input)),
      }),
    ),
  );
};

// A defect in a handler's effect fails only its own request. RpcServer's default
// sends a socket-level Defect frame instead, and the client ends every pending
// request on the socket with it. DefectReporter logs these defects.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const previewAutomationBroker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
    const sql = yield* SqlClient.SqlClient;
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const pathServiceOption = yield* Effect.serviceOption(Path.Path);
    const taskRoutingPolicyPath =
      Option.isSome(serverConfigOption) && Option.isSome(pathServiceOption)
        ? pathServiceOption.value.join(
            serverConfigOption.value.stateDir,
            TaskModelRouter.TASK_ROUTING_POLICY_FILENAME,
          )
        : undefined;
    // Server-lifetime JEV task-aware local model router & compute telemetry shared across clients
    // and wired into InferenceGateway for live Auto-JEV turn dispatch.
    const taskModelRouterOpt = yield* Effect.serviceOption(TaskModelRouter.TaskModelRouter);
    const localComputeTelemetryOpt = yield* Effect.serviceOption(
      LocalComputeTelemetry.LocalComputeTelemetry,
    );
    const taskModelRouter = Option.isSome(taskModelRouterOpt)
      ? taskModelRouterOpt.value
      : yield* TaskModelRouter.make(
          undefined,
          taskRoutingPolicyPath !== undefined ? { policyPath: taskRoutingPolicyPath } : undefined,
        );
    const localComputeTelemetry = Option.isSome(localComputeTelemetryOpt)
      ? localComputeTelemetryOpt.value
      : yield* LocalComputeTelemetry.makeWith().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(TaskModelRouter.TaskModelRouter, taskModelRouter),
              ProcessRunner.layer,
              FetchHttpClient.layer,
            ),
          ),
        );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        InferenceGateway.registerSharedTaskRoutingRuntime({
          router: taskModelRouter,
          telemetry: localComputeTelemetry,
        }),
      ),
      (unregister) => Effect.sync(unregister),
    );
    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const requestUrl = HttpServerRequest.toURL(request);
        if (Option.isNone(requestUrl) || !hasCompatibleOrchestrationProtocol(requestUrl.value)) {
          return HttpServerResponse.jsonUnsafe(
            {
              code: "orchestration_protocol_incompatible",
              message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            },
            { status: 426 },
          );
        }
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        const clientOrigin = readClientConnectionOrigin(request);
        yield* sessions.recordClientConnection(session.sessionId, clientOrigin);
        const rpcWebSocketHttpEffect = yield* Effect.gen(function* () {
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
            Effect.provideService(RpcServer.Protocol, withTerminalOutputWindow(protocol)),
            Effect.provide(
              Layer.merge(RpcAuthorization.layer(session.scopes), rpcInstrumentationLayer),
            ),
            Effect.forkScoped,
          );
          // @effect-diagnostics-next-line returnEffectInGen:off
          return httpEffect;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerWsRpc(session, clientOrigin, previewAutomationBroker, serverBrowser),
              layerWsWorkshopRpc(session),
              layerWsTaskRoutingRpc(session, localComputeTelemetry),
            ).pipe(
              Layer.provideMerge(RpcSerialization.layerJson),
              // Request fibers run in the handlers' context, so this reporter sees
              // their defects, not the rest of the server's.
              Layer.provide(DefectReporter.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              Layer.provide(AgentSessionScanner.layer),
              Layer.provide(ProviderMaintenanceRunner.layer),
              Layer.provide(Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate)),
              Layer.provide(
                Layer.succeed(LocalComputeTelemetry.LocalComputeTelemetry, localComputeTelemetry),
              ),
              // One server-lifetime service means clients share the same PR caches, and a WS
              // mutation invalidates the HTTP diff cache that every client reads from.
              Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
              Layer.provide(OtlpEndpointCheck.layer),
              // Shared like the pull request service, so concurrent generations single-flight.
              Layer.provide(
                Layer.succeed(
                  PullRequestReviewGuideService.PullRequestReviewGuideService,
                  reviewGuides,
                ),
              ),
              Layer.provide(
                SourceControlDiscovery.layer.pipe(
                  Layer.provide(
                    SourceControlProviderRegistry.layer.pipe(
                      Layer.provide(SourceControlBuiltInDrivers.layer),
                      Layer.provideMerge(GitVcsDriver.layer),
                      Layer.provide(
                        VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              rpcWebSocketHttpEffect,
              sessions.awaitInvalidation(session.sessionId).pipe(
                Effect.as(HttpServerResponse.empty()),
                Effect.catchTags({
                  SessionCredentialVerificationError: (error) =>
                    failEnvironmentInternal("internal_error", error),
                }),
              ),
            ),
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
