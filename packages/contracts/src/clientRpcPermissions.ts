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
import { MORNING_BRIEF_WS_METHODS } from "./morningBrief.ts";
import { SECURITY_SCAN_WS_METHODS } from "./securityScan.ts";
import { COWORK_WS_METHODS } from "./cowork.ts";
import { WS_METHODS } from "./rpc.ts";
import { TASK_ROUTING_WS_METHODS } from "./taskRouting.ts";

/** Scopes for `morningBrief.*` endpoints in `WsWorkshopRpcGroup`. */
export const MORNING_BRIEF_RPC_SCOPES = {
  [MORNING_BRIEF_WS_METHODS.morningBriefGetLatest]: AuthOrchestrationReadScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow]: AuthOrchestrationOperateScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy]: AuthOrchestrationOperateScope,
  [MORNING_BRIEF_WS_METHODS.morningBriefDismiss]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.localModelsPull]: AuthOrchestrationOperateScope,
  [WS_METHODS.localModelsCheck]: AuthOrchestrationOperateScope,
  [TASK_ROUTING_WS_METHODS.localComputeBenchmarkModels]: AuthOrchestrationOperateScope,
  ...MORNING_BRIEF_RPC_SCOPES,
  ...SECURITY_SCAN_RPC_SCOPES,
  ...COWORK_RPC_SCOPES,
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
  if (Object.hasOwn(TASK_ROUTING_RPC_SCOPES, method)) {
    return [TASK_ROUTING_RPC_SCOPES[method as keyof typeof TASK_ROUTING_RPC_SCOPES]];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as keyof typeof CLIENT_GUARDED_RPC_SCOPES]]
    : [];
}
