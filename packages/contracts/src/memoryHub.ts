import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { UnitInterval } from "./taskRouting.ts";

export const MEMORY_HUB_WS_METHODS = {
  memoryHubGetOverview: "memoryHub.getOverview",
  memoryHubListItems: "memoryHub.listItems",
  memoryHubUpsertItem: "memoryHub.upsertItem",
  memoryHubDeleteItem: "memoryHub.deleteItem",
  memoryHubConnectFolder: "memoryHub.connectFolder",
  memoryHubRemoveFolder: "memoryHub.removeFolder",
  memoryHubPreviewImport: "memoryHub.previewImport",
  memoryHubCommitImport: "memoryHub.commitImport",
  memoryHubGetConsentPolicy: "memoryHub.getConsentPolicy",
  memoryHubSetConsentPolicy: "memoryHub.setConsentPolicy",
  memoryHubCheckOutboundPrompt: "memoryHub.checkOutboundPrompt",
  memoryHubResolveConsent: "memoryHub.resolveConsent",
  memoryHubListEditProposals: "memoryHub.listEditProposals",
  memoryHubRecordEditSignal: "memoryHub.recordEditSignal",
  memoryHubResolveEditProposal: "memoryHub.resolveEditProposal",
} as const;

export const MEMORY_CATEGORIES = ["identity", "people", "work", "preferences"] as const;
export const MemoryCategory = Schema.Literals(MEMORY_CATEGORIES);
export type MemoryCategory = typeof MemoryCategory.Type;

export const MemorySourceKind = Schema.Literals([
  "manual",
  "chatgpt_import",
  "claude_import",
  "paste_import",
  "edit_learning",
  "folder_context",
]);
export type MemorySourceKind = typeof MemorySourceKind.Type;

export const MemoryItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  category: MemoryCategory,
  title: TrimmedNonEmptyString,
  content: Schema.String,
  sourceKind: MemorySourceKind,
  sourceRef: Schema.optional(Schema.String),
  approved: Schema.Boolean,
  confidence: Schema.optional(UnitInterval),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MemoryItem = typeof MemoryItem.Type;

export const MemoryConnectedFolder = Schema.Struct({
  id: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  includeGlobs: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  lastIndexedAt: Schema.NullOr(IsoDateTime),
  fileCount: NonNegativeInt,
});
export type MemoryConnectedFolder = typeof MemoryConnectedFolder.Type;

export const MemoryImportFormat = Schema.Literals(["chatgpt", "claude", "text"]);
export type MemoryImportFormat = typeof MemoryImportFormat.Type;

export const MemoryImportCandidate = Schema.Struct({
  tempId: TrimmedNonEmptyString,
  category: MemoryCategory,
  title: TrimmedNonEmptyString,
  content: Schema.String,
  rationale: Schema.String,
});
export type MemoryImportCandidate = typeof MemoryImportCandidate.Type;

export const MemoryImportPreview = Schema.Struct({
  importId: TrimmedNonEmptyString,
  format: MemoryImportFormat,
  conversationCount: NonNegativeInt,
  candidates: Schema.Array(MemoryImportCandidate),
});
export type MemoryImportPreview = typeof MemoryImportPreview.Type;

export const MemoryOutboundDestination = Schema.Literals(["web_search", "cloud_provider"]);
export type MemoryOutboundDestination = typeof MemoryOutboundDestination.Type;

export const MemoryOutboundSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  category: MemoryCategory,
  title: TrimmedNonEmptyString,
  preview: Schema.String,
});
export type MemoryOutboundSummary = typeof MemoryOutboundSummary.Type;

export const MemoryOutboundConsentRequest = Schema.Struct({
  consentId: TrimmedNonEmptyString,
  destination: MemoryOutboundDestination,
  providerLabel: TrimmedNonEmptyString,
  queryPreview: Schema.String,
  memoryIds: Schema.Array(TrimmedNonEmptyString),
  memorySummaries: Schema.Array(MemoryOutboundSummary),
});
export type MemoryOutboundConsentRequest = typeof MemoryOutboundConsentRequest.Type;

export const MemoryConsentPolicy = Schema.Literals([
  "ask_always",
  "allow_trusted_search",
  "never_send_memories",
]);
export type MemoryConsentPolicy = typeof MemoryConsentPolicy.Type;

export const MemoryConsentSettingsState = Schema.Struct({
  policy: MemoryConsentPolicy,
  trustedProviders: Schema.Array(TrimmedNonEmptyString),
  editLearningEnabled: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});
export type MemoryConsentSettingsState = typeof MemoryConsentSettingsState.Type;

export const EditLearningProposalStatus = Schema.Literals(["pending", "accepted", "dismissed"]);
export type EditLearningProposalStatus = typeof EditLearningProposalStatus.Type;

export const EditLearningProposal = Schema.Struct({
  id: TrimmedNonEmptyString,
  category: Schema.Literals(["preferences", "work"]),
  title: TrimmedNonEmptyString,
  content: Schema.String,
  evidenceSummary: Schema.String,
  createdAt: IsoDateTime,
  status: EditLearningProposalStatus,
});
export type EditLearningProposal = typeof EditLearningProposal.Type;

export const MemoryHubCategoryCount = Schema.Struct({
  category: MemoryCategory,
  count: NonNegativeInt,
});
export type MemoryHubCategoryCount = typeof MemoryHubCategoryCount.Type;

export const MemoryHubOverview = Schema.Struct({
  totalItems: NonNegativeInt,
  approvedItems: NonNegativeInt,
  categoryCounts: Schema.Array(MemoryHubCategoryCount),
  connectedFolders: Schema.Array(MemoryConnectedFolder),
  pendingEditProposals: NonNegativeInt,
  consentPolicy: MemoryConsentPolicy,
  trustedProviders: Schema.Array(TrimmedNonEmptyString),
  recentItems: Schema.Array(MemoryItem),
});
export type MemoryHubOverview = typeof MemoryHubOverview.Type;

export const MemoryHubListItemsInput = Schema.Struct({
  category: Schema.optional(MemoryCategory),
  approvedOnly: Schema.optional(Schema.Boolean),
  search: Schema.optional(Schema.String),
});
export type MemoryHubListItemsInput = typeof MemoryHubListItemsInput.Type;

export const MemoryHubListItemsResult = Schema.Struct({
  items: Schema.Array(MemoryItem),
});
export type MemoryHubListItemsResult = typeof MemoryHubListItemsResult.Type;

export const MemoryHubUpsertItemInput = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString),
  category: MemoryCategory,
  title: TrimmedNonEmptyString,
  content: Schema.String,
  sourceKind: Schema.optional(MemorySourceKind),
  sourceRef: Schema.optional(Schema.String),
  approved: Schema.optional(Schema.Boolean),
  confidence: Schema.optional(UnitInterval),
});
export type MemoryHubUpsertItemInput = typeof MemoryHubUpsertItemInput.Type;

export const MemoryHubDeleteItemInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type MemoryHubDeleteItemInput = typeof MemoryHubDeleteItemInput.Type;

export const MemoryHubDeleteItemResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  deleted: Schema.Boolean,
});
export type MemoryHubDeleteItemResult = typeof MemoryHubDeleteItemResult.Type;

export const MemoryHubConnectFolderInput = Schema.Struct({
  path: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
  includeGlobs: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MemoryHubConnectFolderInput = typeof MemoryHubConnectFolderInput.Type;

export const MemoryHubRemoveFolderInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type MemoryHubRemoveFolderInput = typeof MemoryHubRemoveFolderInput.Type;

export const MemoryHubRemoveFolderResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  removed: Schema.Boolean,
});
export type MemoryHubRemoveFolderResult = typeof MemoryHubRemoveFolderResult.Type;

export const MemoryHubPreviewImportInput = Schema.Struct({
  format: MemoryImportFormat,
  filePath: Schema.optional(TrimmedNonEmptyString),
  rawContent: Schema.optional(Schema.String),
});
export type MemoryHubPreviewImportInput = typeof MemoryHubPreviewImportInput.Type;

export const MemoryHubCommitImportCandidate = Schema.Struct({
  tempId: TrimmedNonEmptyString,
  category: MemoryCategory,
  title: TrimmedNonEmptyString,
  content: Schema.String,
});
export type MemoryHubCommitImportCandidate = typeof MemoryHubCommitImportCandidate.Type;

export const MemoryHubCommitImportInput = Schema.Struct({
  importId: TrimmedNonEmptyString,
  format: MemoryImportFormat,
  accepted: Schema.Array(MemoryHubCommitImportCandidate),
});
export type MemoryHubCommitImportInput = typeof MemoryHubCommitImportInput.Type;

export const MemoryHubCommitImportResult = Schema.Struct({
  importedCount: NonNegativeInt,
  items: Schema.Array(MemoryItem),
});
export type MemoryHubCommitImportResult = typeof MemoryHubCommitImportResult.Type;

export const MemoryHubSetConsentPolicyInput = Schema.Struct({
  policy: MemoryConsentPolicy,
  trustedProviders: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  editLearningEnabled: Schema.optional(Schema.Boolean),
});
export type MemoryHubSetConsentPolicyInput = typeof MemoryHubSetConsentPolicyInput.Type;

export const MemoryHubCheckOutboundPromptInput = Schema.Struct({
  prompt: Schema.String,
  destination: MemoryOutboundDestination,
  providerLabel: TrimmedNonEmptyString,
  includeMemoryIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MemoryHubCheckOutboundPromptInput = typeof MemoryHubCheckOutboundPromptInput.Type;

export const MemoryHubCheckOutboundPromptResult = Schema.Struct({
  status: Schema.Literals(["allowed", "needs_consent", "stripped"]),
  selectedMemoryIds: Schema.Array(TrimmedNonEmptyString),
  consentRequest: Schema.optional(MemoryOutboundConsentRequest),
});
export type MemoryHubCheckOutboundPromptResult = typeof MemoryHubCheckOutboundPromptResult.Type;

export const MemoryHubConsentDecision = Schema.Literals([
  "send_once",
  "send_without_memories",
  "always_allow_provider",
  "cancel",
]);
export type MemoryHubConsentDecision = typeof MemoryHubConsentDecision.Type;

export const MemoryHubResolveConsentInput = Schema.Struct({
  consentId: TrimmedNonEmptyString,
  decision: MemoryHubConsentDecision,
  providerLabel: Schema.optional(TrimmedNonEmptyString),
  destination: Schema.optional(MemoryOutboundDestination),
  memoryIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MemoryHubResolveConsentInput = typeof MemoryHubResolveConsentInput.Type;

export const MemoryHubResolveConsentResult = Schema.Struct({
  consentId: TrimmedNonEmptyString,
  approved: Schema.Boolean,
  includeMemories: Schema.Boolean,
  approvedConsentId: Schema.optional(TrimmedNonEmptyString),
});
export type MemoryHubResolveConsentResult = typeof MemoryHubResolveConsentResult.Type;

export const MemoryHubListEditProposalsInput = Schema.Struct({
  status: Schema.optional(EditLearningProposalStatus),
});
export type MemoryHubListEditProposalsInput = typeof MemoryHubListEditProposalsInput.Type;

export const MemoryHubListEditProposalsResult = Schema.Struct({
  proposals: Schema.Array(EditLearningProposal),
});
export type MemoryHubListEditProposalsResult = typeof MemoryHubListEditProposalsResult.Type;

export const MemoryHubRecordEditSignalInput = Schema.Struct({
  originalText: Schema.String,
  editedText: Schema.String,
  filePath: Schema.optional(Schema.String),
});
export type MemoryHubRecordEditSignalInput = typeof MemoryHubRecordEditSignalInput.Type;

export const MemoryHubRecordEditSignalResult = Schema.Struct({
  proposal: Schema.NullOr(EditLearningProposal),
});
export type MemoryHubRecordEditSignalResult = typeof MemoryHubRecordEditSignalResult.Type;

export const MemoryHubResolveEditProposalInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  decision: Schema.Literals(["accept", "dismiss"]),
  title: Schema.optional(TrimmedNonEmptyString),
  content: Schema.optional(Schema.String),
});
export type MemoryHubResolveEditProposalInput = typeof MemoryHubResolveEditProposalInput.Type;

export const MemoryHubResolveEditProposalResult = Schema.Struct({
  proposal: EditLearningProposal,
  createdMemoryItem: Schema.optional(MemoryItem),
});
export type MemoryHubResolveEditProposalResult = typeof MemoryHubResolveEditProposalResult.Type;

export class MemoryHubError extends Schema.TaggedError<MemoryHubError>()("MemoryHubError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export const WsMemoryHubGetOverviewRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubGetOverview, {
  payload: Schema.Struct({}),
  success: MemoryHubOverview,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubListItemsRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubListItems, {
  payload: MemoryHubListItemsInput,
  success: MemoryHubListItemsResult,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubUpsertItemRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubUpsertItem, {
  payload: MemoryHubUpsertItemInput,
  success: MemoryItem,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubDeleteItemRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubDeleteItem, {
  payload: MemoryHubDeleteItemInput,
  success: MemoryHubDeleteItemResult,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubConnectFolderRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubConnectFolder, {
  payload: MemoryHubConnectFolderInput,
  success: MemoryConnectedFolder,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubRemoveFolderRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubRemoveFolder, {
  payload: MemoryHubRemoveFolderInput,
  success: MemoryHubRemoveFolderResult,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubPreviewImportRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubPreviewImport, {
  payload: MemoryHubPreviewImportInput,
  success: MemoryImportPreview,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubCommitImportRpc = Rpc.make(MEMORY_HUB_WS_METHODS.memoryHubCommitImport, {
  payload: MemoryHubCommitImportInput,
  success: MemoryHubCommitImportResult,
  error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
});

export const WsMemoryHubGetConsentPolicyRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubGetConsentPolicy,
  {
    payload: Schema.Struct({}),
    success: MemoryConsentSettingsState,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubSetConsentPolicyRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubSetConsentPolicy,
  {
    payload: MemoryHubSetConsentPolicyInput,
    success: MemoryConsentSettingsState,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubCheckOutboundPromptRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubCheckOutboundPrompt,
  {
    payload: MemoryHubCheckOutboundPromptInput,
    success: MemoryHubCheckOutboundPromptResult,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubResolveConsentRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubResolveConsent,
  {
    payload: MemoryHubResolveConsentInput,
    success: MemoryHubResolveConsentResult,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubListEditProposalsRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubListEditProposals,
  {
    payload: MemoryHubListEditProposalsInput,
    success: MemoryHubListEditProposalsResult,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubRecordEditSignalRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubRecordEditSignal,
  {
    payload: MemoryHubRecordEditSignalInput,
    success: MemoryHubRecordEditSignalResult,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);

export const WsMemoryHubResolveEditProposalRpc = Rpc.make(
  MEMORY_HUB_WS_METHODS.memoryHubResolveEditProposal,
  {
    payload: MemoryHubResolveEditProposalInput,
    success: MemoryHubResolveEditProposalResult,
    error: Schema.Union([MemoryHubError, EnvironmentAuthorizationError]),
  },
);
