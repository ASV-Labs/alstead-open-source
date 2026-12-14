import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const COWORK_WS_METHODS = {
  coworkListPolicies: "cowork.listPolicies",
  coworkUpsertPolicy: "cowork.upsertPolicy",
  coworkListGuestSessions: "cowork.listGuestSessions",
  coworkCreateGuestSession: "cowork.createGuestSession",
  coworkFreezeGuestSession: "cowork.freezeGuestSession",
  coworkRevokeGuestSession: "cowork.revokeGuestSession",
  coworkQuery: "cowork.query",
  coworkListEscalations: "cowork.listEscalations",
  coworkResolveEscalation: "cowork.resolveEscalation",
} as const;

/**
 * Five-tier explicit trust ladder (RFC-001):
 * - L0: Off (Private — Default, zero egress)
 * - L1: Office Hours Concierge (published summaries/docs/notes only)
 * - L2: Read-Only Repo Q&A (confined read-only on single project root)
 * - L3: Supervised Co-Work (isolated guest Git worktree, approval-required)
 * - L4: Trusted Co-Operator ("No Rules" / full access opt-in with typed confirmation + revocable lease)
 */
export const CoworkAccessTier = Schema.Literals(["L0", "L1", "L2", "L3", "L4"]);
export type CoworkAccessTier = typeof CoworkAccessTier.Type;

export const WorktreeOwnerKind = Schema.Literals(["local", "coworker", "team-agent"]);
export type WorktreeOwnerKind = typeof WorktreeOwnerKind.Type;

export const CoworkGuestSessionStatus = Schema.Literals(["active", "frozen", "revoked"]);
export type CoworkGuestSessionStatus = typeof CoworkGuestSessionStatus.Type;

export const CoworkEscalationStatus = Schema.Literals(["open", "answered", "dismissed"]);
export type CoworkEscalationStatus = typeof CoworkEscalationStatus.Type;

export const CoworkProjectPolicy = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  agentHandle: TrimmedNonEmptyString,
  accessTier: CoworkAccessTier,
  /** Opt-in summary exposed to L1 Concierge & Cloud Shadow when laptop is offline. */
  publishedSummary: Schema.String,
  /** Comma-separated or normalized list of allowed teammate handles (empty = workspace members when > L0). */
  allowedHandles: Schema.Array(TrimmedNonEmptyString),
  /** Default true: routes incoming L1/L2 queries to $0 local JEV model. */
  preferLocalModel: Schema.Boolean,
  /** Default true: runs deterministic SecurityScan redaction before any reply leaves the machine. */
  enforceOutboundScrubber: Schema.Boolean,
  /** Max queries per caller per 24h (0 = unlimited). */
  dailyQueryCapPerCaller: NonNegativeInt,
  /** Optional default lease duration in hours for L3/L4 guest worktrees. */
  defaultLeaseHours: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type CoworkProjectPolicy = typeof CoworkProjectPolicy.Type;

export const CoworkUpsertPolicyInput = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  agentHandle: Schema.optional(TrimmedNonEmptyString),
  accessTier: CoworkAccessTier,
  publishedSummary: Schema.optional(Schema.String),
  allowedHandles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  preferLocalModel: Schema.optional(Schema.Boolean),
  enforceOutboundScrubber: Schema.optional(Schema.Boolean),
  dailyQueryCapPerCaller: Schema.optional(NonNegativeInt),
  defaultLeaseHours: Schema.optional(NonNegativeInt),
  /** Required to be `true` when enabling L4 ("No Rules" / Trusted Co-Operator). */
  confirmFullAccess: Schema.optional(Schema.Boolean),
});
export type CoworkUpsertPolicyInput = typeof CoworkUpsertPolicyInput.Type;

export const CoworkGuestSession = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  projectCwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  ownerKind: WorktreeOwnerKind,
  ownerHandle: TrimmedNonEmptyString,
  delegatedByHandle: TrimmedNonEmptyString,
  agentId: TrimmedNonEmptyString,
  agentDisplayName: TrimmedNonEmptyString,
  provider: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  accessTier: CoworkAccessTier,
  worktreeRelPath: TrimmedNonEmptyString,
  branchName: TrimmedNonEmptyString,
  status: CoworkGuestSessionStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  boundPrincipalId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type CoworkGuestSession = typeof CoworkGuestSession.Type;

export const CoworkCreateGuestSessionInput = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  ownerHandle: TrimmedNonEmptyString,
  delegatedByHandle: TrimmedNonEmptyString,
  agentId: TrimmedNonEmptyString,
  agentDisplayName: Schema.optional(TrimmedNonEmptyString),
  provider: Schema.optional(TrimmedNonEmptyString),
  model: Schema.optional(TrimmedNonEmptyString),
  slug: TrimmedNonEmptyString,
  accessTier: Schema.Literals(["L3", "L4"]),
  leaseHours: Schema.optional(NonNegativeInt),
  confirmFullAccess: Schema.optional(Schema.Boolean),
  boundPrincipalId: Schema.optional(TrimmedNonEmptyString),
});
export type CoworkCreateGuestSessionInput = typeof CoworkCreateGuestSessionInput.Type;

export const CoworkSessionIdInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type CoworkSessionIdInput = typeof CoworkSessionIdInput.Type;

export const CoworkCitation = Schema.Struct({
  repo: TrimmedNonEmptyString,
  path: Schema.String,
  line: Schema.optional(NonNegativeInt),
  commitSha: Schema.optional(Schema.String),
});
export type CoworkCitation = typeof CoworkCitation.Type;

export const CoworkQueryInput = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  callerHandle: TrimmedNonEmptyString,
  callerAgentId: Schema.optional(TrimmedNonEmptyString),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  hopCount: Schema.optional(NonNegativeInt),
  visitedAgents: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  customWatchlist: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type CoworkQueryInput = typeof CoworkQueryInput.Type;

export const CoworkReplyReceipt = Schema.Struct({
  queryId: TrimmedNonEmptyString,
  projectCwd: TrimmedNonEmptyString,
  agentHandle: TrimmedNonEmptyString,
  accessTier: CoworkAccessTier,
  source: Schema.Literals(["local-concierge", "cloud-shadow"]),
  answer: Schema.String,
  citations: Schema.Array(CoworkCitation),
  confidence: Schema.Literals(["high", "medium", "low"]),
  needsHumanEscalation: Schema.Boolean,
  escalationId: Schema.NullOr(TrimmedNonEmptyString),
  redactionsApplied: NonNegativeInt,
  modelUsed: Schema.NullOr(TrimmedNonEmptyString),
  answeredAt: IsoDateTime,
});
export type CoworkReplyReceipt = typeof CoworkReplyReceipt.Type;

export const CoworkEscalation = Schema.Struct({
  escalationId: TrimmedNonEmptyString,
  projectCwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  agentHandle: TrimmedNonEmptyString,
  callerHandle: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  draftAnswer: Schema.NullOr(Schema.String),
  resolutionAnswer: Schema.NullOr(Schema.String),
  status: CoworkEscalationStatus,
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type CoworkEscalation = typeof CoworkEscalation.Type;

export const CoworkResolveEscalationInput = Schema.Struct({
  escalationId: TrimmedNonEmptyString,
  status: Schema.Literals(["answered", "dismissed"]),
  resolutionAnswer: Schema.optional(Schema.String),
  /** If true, appends the corrected answer into the project's L1 published summary memory. */
  saveToConciergeMemory: Schema.optional(Schema.Boolean),
});
export type CoworkResolveEscalationInput = typeof CoworkResolveEscalationInput.Type;

export class CoworkError extends Schema.TaggedError<CoworkError>()("CoworkError", {
  code: Schema.String,
  message: Schema.String,
}) {}

const CoworkRpcErrors = Schema.Union([CoworkError, EnvironmentAuthorizationError]);

export const WsCoworkListPoliciesRpc = Rpc.make(COWORK_WS_METHODS.coworkListPolicies, {
  payload: Schema.Struct({}),
  success: Schema.Array(CoworkProjectPolicy),
  error: CoworkRpcErrors,
});

export const WsCoworkUpsertPolicyRpc = Rpc.make(COWORK_WS_METHODS.coworkUpsertPolicy, {
  payload: CoworkUpsertPolicyInput,
  success: CoworkProjectPolicy,
  error: CoworkRpcErrors,
});

export const WsCoworkListGuestSessionsRpc = Rpc.make(COWORK_WS_METHODS.coworkListGuestSessions, {
  payload: Schema.Struct({
    includeRevoked: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Array(CoworkGuestSession),
  error: CoworkRpcErrors,
});

export const WsCoworkCreateGuestSessionRpc = Rpc.make(COWORK_WS_METHODS.coworkCreateGuestSession, {
  payload: CoworkCreateGuestSessionInput,
  success: CoworkGuestSession,
  error: CoworkRpcErrors,
});

export const WsCoworkFreezeGuestSessionRpc = Rpc.make(COWORK_WS_METHODS.coworkFreezeGuestSession, {
  payload: CoworkSessionIdInput,
  success: CoworkGuestSession,
  error: CoworkRpcErrors,
});

export const WsCoworkRevokeGuestSessionRpc = Rpc.make(COWORK_WS_METHODS.coworkRevokeGuestSession, {
  payload: CoworkSessionIdInput,
  success: CoworkGuestSession,
  error: CoworkRpcErrors,
});

export const WsCoworkQueryRpc = Rpc.make(COWORK_WS_METHODS.coworkQuery, {
  payload: CoworkQueryInput,
  success: CoworkReplyReceipt,
  error: CoworkRpcErrors,
});

export const WsCoworkListEscalationsRpc = Rpc.make(COWORK_WS_METHODS.coworkListEscalations, {
  payload: Schema.Struct({
    status: Schema.optional(CoworkEscalationStatus),
  }),
  success: Schema.Array(CoworkEscalation),
  error: CoworkRpcErrors,
});

export const WsCoworkResolveEscalationRpc = Rpc.make(COWORK_WS_METHODS.coworkResolveEscalation, {
  payload: CoworkResolveEscalationInput,
  success: CoworkEscalation,
  error: CoworkRpcErrors,
});
