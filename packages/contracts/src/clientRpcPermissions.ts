import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { APP_STUDIO_WS_METHODS } from "./appStudio.ts";
import { COMPARE_WS_METHODS } from "./compareModels.ts";
import { MEMORY_HUB_WS_METHODS } from "./memoryHub.ts";
import { MORNING_BRIEF_WS_METHODS } from "./morningBrief.ts";
import { PERSISTENT_WS_METHODS } from "./persistentMode.ts";
import { SECURITY_SCAN_WS_METHODS } from "./securityScan.ts";
import { SWARM_WS_METHODS } from "./swarm.ts";
import { COWORK_WS_METHODS } from "./cowork.ts";
import { HALO_WS_METHODS } from "./halo.ts";
import { WS_METHODS } from "./rpc.ts";
import { TASK_ROUTING_WS_METHODS } from "./taskRouting.ts";

/** Scopes for `morningBrief.*` endpoints in `WsWorkshopRpcGroup`. */
export const MORNING_BRIEF_RPC_SCOPES = {
  [MORNING_BRIEF_WS_METHODS.morningBriefGetLatest]: AuthOrchestrationReadScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow]: AuthOrchestrationOperateScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy]: AuthOrchestrationOperateScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefDismiss]: AuthOrchestrationOperateScope,
} as const;

/** Scopes for `persistent.*` endpoints in `WsWorkshopRpcGroup`. */
export const PERSISTENT_RPC_SCOPES = {
  [PERSISTENT_WS_METHODS.persistentListSessions]: AuthOrchestrationReadScope,
  [PERSISTENT_WS_METHODS.persistentGetSession]: AuthOrchestrationReadScope,
  [PERSISTENT_WS_METHODS.persistentReadArtifact]: AuthOrchestrationReadScope,
  [PERSISTENT_WS_METHODS.persistentGetCapabilities]: AuthOrchestrationReadScope,
  [PERSISTENT_WS_METHODS.persistentCreateSession]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentPauseSession]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentResumeSession]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentCancelSession]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentSteerSession]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentExtendDeadline]: AuthOrchestrationOperateScope,
  [PERSISTENT_WS_METHODS.persistentLaunchOvernight]: AuthOrchestrationOperateScope,
} as const;

/** Scopes for `appStudio.*` endpoints in `WsWorkshopRpcGroup`. */
export const APP_STUDIO_RPC_SCOPES = {
  [APP_STUDIO_WS_METHODS.appStudioVerifyAndPublish]: AuthOrchestrationOperateScope,
  [APP_STUDIO_WS_METHODS.appStudioSaveApp]: AuthOrchestrationOperateScope,
  [APP_STUDIO_WS_METHODS.appStudioListApps]: AuthOrchestrationReadScope,
  [APP_STUDIO_WS_METHODS.appStudioGetApp]: AuthOrchestrationReadScope,
  [APP_STUDIO_WS_METHODS.appStudioUpdateAppText]: AuthOrchestrationOperateScope,
  [APP_STUDIO_WS_METHODS.appStudioUpdateAppTheme]: AuthOrchestrationOperateScope,
  [APP_STUDIO_WS_METHODS.appStudioRestoreVersion]: AuthOrchestrationOperateScope,
} as const;

/** Scopes for `compare.*` endpoints in `WsWorkshopRpcGroup`. */
export const COMPARE_RPC_SCOPES = {
  [COMPARE_WS_METHODS.compareStart]: AuthOrchestrationOperateScope,
  [COMPARE_WS_METHODS.compareSendFollowUp]: AuthOrchestrationOperateScope,
  [COMPARE_WS_METHODS.compareSelectWinner]: AuthOrchestrationOperateScope,
  [COMPARE_WS_METHODS.compareGetSession]: AuthOrchestrationReadScope,
} as const;

/** Scopes for `swarm.*` endpoints in `WsWorkshopRpcGroup`. */
export const SWARM_RPC_SCOPES = {
  [SWARM_WS_METHODS.swarmRun]: AuthOrchestrationOperateScope,
  [SWARM_WS_METHODS.swarmCancel]: AuthOrchestrationOperateScope,
  [SWARM_WS_METHODS.swarmGetRun]: AuthOrchestrationReadScope,
  [SWARM_WS_METHODS.swarmListSaved]: AuthOrchestrationReadScope,
  [SWARM_WS_METHODS.swarmSavePreset]: AuthOrchestrationOperateScope,
  [SWARM_WS_METHODS.swarmDeletePreset]: AuthOrchestrationOperateScope,
} as const;

/** Scopes for `memoryHub.*` endpoints in `WsWorkshopRpcGroup`. */
export const MEMORY_HUB_RPC_SCOPES = {
  [MEMORY_HUB_WS_METHODS.memoryHubGetOverview]: AuthOrchestrationReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubListItems]: AuthOrchestrationReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubUpsertItem]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubDeleteItem]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubConnectFolder]: AuthFilesystemReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubRemoveFolder]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubPreviewImport]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubCommitImport]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy]: AuthOrchestrationReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubSetConsentPolicy]: AuthSettingsWriteScope,
  [MEMORY_HUB_WS_METHODS.memoryHubCheckOutboundPrompt]: AuthOrchestrationReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubResolveConsent]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubListEditProposals]: AuthOrchestrationReadScope,
  [MEMORY_HUB_WS_METHODS.memoryHubRecordEditSignal]: AuthOrchestrationOperateScope,
  [MEMORY_HUB_WS_METHODS.memoryHubResolveEditProposal]: AuthOrchestrationOperateScope,
} as const;

/** Scopes for `securityScan.*` endpoints in `WsWorkshopRpcGroup`. */
export const SECURITY_SCAN_RPC_SCOPES = {
  [SECURITY_SCAN_WS_METHODS.securityScanRun]: AuthFilesystemReadScope,
  [SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore]: AuthSourceControlWriteScope,
  [SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding]: AuthSourceControlWriteScope,
} as const;

/** Scopes for `cowork.*` endpoints in `WsWorkshopRpcGroup` (RFC-001). */
export const COWORK_RPC_SCOPES = {
  [COWORK_WS_METHODS.coworkListPolicies]: AuthOrchestrationReadScope,
  [COWORK_WS_METHODS.coworkUpsertPolicy]: AuthAccessWriteScope,
  [COWORK_WS_METHODS.coworkListGuestSessions]: AuthOrchestrationReadScope,
  [COWORK_WS_METHODS.coworkCreateGuestSession]: AuthAccessWriteScope,
  [COWORK_WS_METHODS.coworkFreezeGuestSession]: AuthAccessWriteScope,
  [COWORK_WS_METHODS.coworkRevokeGuestSession]: AuthAccessWriteScope,
  [COWORK_WS_METHODS.coworkQuery]: AuthOrchestrationOperateScope,
  [COWORK_WS_METHODS.coworkListEscalations]: AuthOrchestrationReadScope,
  [COWORK_WS_METHODS.coworkResolveEscalation]: AuthAccessWriteScope,
} as const;

/** Scopes for `halo.*` endpoints in `WsWorkshopRpcGroup`. */
export const HALO_RPC_SCOPES = {
  [HALO_WS_METHODS.haloGetState]: AuthOrchestrationReadScope,
  [HALO_WS_METHODS.haloSetArmed]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloKill]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloUpdateSettings]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloCheckPermissions]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloRequestPermission]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloRestartHelpers]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloResolveApproval]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloRevokeGrant]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloClearAnnotations]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloTestScreenshot]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloTestLocate]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloLiveContext]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloRunLocalProcedure]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloSaveWorkflow]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloDeleteWorkflow]: AuthAccessWriteScope,
  [HALO_WS_METHODS.haloSubscribeState]: AuthOrchestrationReadScope,
  [HALO_WS_METHODS.haloSubscribeOverlay]: AuthAccessWriteScope,
} as const;

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Endpoint checks exist to configure exports, so they need the same grant as saving them.
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  // Re-probes servers the user already registered, like refreshing provider status.
  [WS_METHODS.serverRefreshInferenceServers]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetInferenceUsage]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetThreadInferenceRequest]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetThreadInferenceStop]: AuthOrchestrationReadScope,
  // It sends test images to a registered server, spending its generation time, and ends in a
  // verdict that decides what Pi and OpenCode send, so it needs the grant that edits that server
  // (`inferenceServers` is a providers:manage settings key).
  [WS_METHODS.serverCheckInferenceModelImages]: AuthProvidersManageScope,
  // It connects to every listening port on the server's computer, and what it finds is only
  // useful for registering or moving a model server, which also needs providers:manage.
  [WS_METHODS.serverDiscoverInferenceServers]: AuthProvidersManageScope,
  // Resource figures only: total memory, which resource telemetry already shows, plus the chip,
  // each GPU's name and memory, and free disk on the volume holding the Workshop home.
  [WS_METHODS.serverGetComputerHardware]: AuthOrchestrationReadScope,
  // It downloads gigabytes onto the server's computer and adds a model to its model server.
  [WS_METHODS.serverPullInferenceModel]: AuthProvidersManageScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [WS_METHODS.agentBoardMutate]: AuthOrchestrationOperateScope,
  [WS_METHODS.alsteadBoardSyncDecide]: AuthOrchestrationOperateScope,
  [WS_METHODS.alsteadBoardSyncConfigure]: AuthSettingsWriteScope,
  [WS_METHODS.alsteadBoardSyncClear]: AuthSettingsWriteScope,
  // Downloading a model and running one use this machine's disk and memory.
  [WS_METHODS.localModelsSetupOllama]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsPull]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsCancelPull]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsCheck]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsTrending]: AuthOrchestrationReadScope,
  [WS_METHODS.localModelsIssueLanSyncToken]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsPullFromPeer]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsGetPeerPullStatus]: AuthOrchestrationReadScope,
  [TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeGetCapacitySnapshot]: AuthOrchestrationReadScope,
  [TASK_ROUTING_WS_METHODS.localComputeStartBenchmarkRun]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeStopBenchmarkRun]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeResumeBenchmarkRun]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeListBenchmarkHistory]: AuthOrchestrationReadScope,
  ...MORNING_BRIEF_RPC_SCOPES,
  ...PERSISTENT_RPC_SCOPES,
  ...APP_STUDIO_RPC_SCOPES,
  ...COMPARE_RPC_SCOPES,
  ...SWARM_RPC_SCOPES,
  ...MEMORY_HUB_RPC_SCOPES,
  ...SECURITY_SCAN_RPC_SCOPES,
  ...COWORK_RPC_SCOPES,
  ...HALO_RPC_SCOPES,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag =
  | keyof typeof CLIENT_GUARDED_RPC_SCOPES
  | keyof typeof TASK_ROUTING_RPC_SCOPES;

/** Scopes for `WsTaskRoutingRpcGroup` (`localCompute.*`) endpoints. */
export const TASK_ROUTING_RPC_SCOPES = {
  [TASK_ROUTING_WS_METHODS.localComputeGetTelemetry]: AuthOrchestrationReadScope,
  [TASK_ROUTING_WS_METHODS.localComputeUpdateRoutingPolicy]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeRouteTask]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeSwitchModel]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeUnloadModel]: AuthOrchestrationOperateScope,
} as const;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (
    method === WS_METHODS.scheduledTasksUpsert &&
    input !== null &&
    typeof input === "object" &&
    "gateScript" in input &&
    typeof (input as { readonly gateScript?: unknown }).gateScript === "string" &&
    (input as { readonly gateScript: string }).gateScript.trim().length > 0
  ) {
    return [AuthOrchestrationOperateScope, AuthTerminalOperateScope];
  }
  if (
    method === SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore ||
    method === SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding
  ) {
    return [AuthSourceControlWriteScope, AuthFilesystemWriteScope];
  }
  if (method === COWORK_WS_METHODS.coworkUpsertPolicy) {
    const isFullAccess =
      input !== null &&
      typeof input === "object" &&
      "accessTier" in input &&
      (input as { readonly accessTier?: unknown }).accessTier === "L4";
    return isFullAccess
      ? [AuthAccessWriteScope, AuthSettingsWriteScope, AuthTerminalOperateScope]
      : [AuthAccessWriteScope, AuthSettingsWriteScope];
  }
  if (method === COWORK_WS_METHODS.coworkCreateGuestSession) {
    const isFullAccess =
      input !== null &&
      typeof input === "object" &&
      "accessTier" in input &&
      (input as { readonly accessTier?: unknown }).accessTier === "L4";
    return isFullAccess
      ? [
          AuthAccessWriteScope,
          AuthOrchestrationOperateScope,
          AuthSourceControlWriteScope,
          AuthTerminalOperateScope,
        ]
      : [AuthAccessWriteScope, AuthOrchestrationOperateScope, AuthSourceControlWriteScope];
  }
  if (Object.hasOwn(PERSISTENT_RPC_SCOPES, method)) {
    return [PERSISTENT_RPC_SCOPES[method as keyof typeof PERSISTENT_RPC_SCOPES]];
  }
  if (Object.hasOwn(TASK_ROUTING_RPC_SCOPES, method)) {
    return [TASK_ROUTING_RPC_SCOPES[method as keyof typeof TASK_ROUTING_RPC_SCOPES]];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as keyof typeof CLIENT_GUARDED_RPC_SCOPES]]
    : [];
}
