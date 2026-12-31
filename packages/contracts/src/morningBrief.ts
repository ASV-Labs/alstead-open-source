import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PersistentSessionStatus } from "./persistentMode.ts";
import { NonNegativeNumber, TaskLane } from "./taskRouting.ts";

export const MORNING_BRIEF_WS_METHODS = {
  morningBriefGetLatest: "morningBrief.getLatest",
  morningBriefGenerateNow: "morningBrief.generateNow",
  morningBriefUpdatePolicy: "morningBrief.updatePolicy",
  morningBriefDismiss: "morningBrief.dismiss",
} as const;

export const MorningBriefRunHourLocal = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 23 }),
);
export const MorningBriefMaxProjects = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 20 }),
);

export const MorningBriefSchedulePolicy = Schema.Struct({
  /** Opt-in nightly dreaming schedule. Disabled by default. */
  enabled: Schema.Boolean,
  /** Local wall-clock hour (0..23) when the daily brief runs. */
  runHourLocal: MorningBriefRunHourLocal,
  /** Maximum active projects inspected per brief (1..20). */
  maxProjects: MorningBriefMaxProjects,
  /** Hard-enforced $0 local loopback inference only; never sends project data to cloud/remote hosts. */
  localOnly: Schema.Literal(true),
  /** Immediately sends keep_alive=0 to unload the local model after synthesis. */
  autoUnloadAfterRun: Schema.Boolean,
});
export type MorningBriefSchedulePolicy = typeof MorningBriefSchedulePolicy.Type;

export const DEFAULT_MORNING_BRIEF_POLICY: MorningBriefSchedulePolicy = {
  enabled: false,
  runHourLocal: 3,
  maxProjects: 6,
  localOnly: true,
  autoUnloadAfterRun: true,
};

export const MorningBriefSchedulePolicyPatch = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  runHourLocal: Schema.optional(MorningBriefRunHourLocal),
  maxProjects: Schema.optional(MorningBriefMaxProjects),
  /** Only `true` is permitted; callers cannot disable loopback-only enforcement over RPC. */
  localOnly: Schema.optional(Schema.Literal(true)),
  autoUnloadAfterRun: Schema.optional(Schema.Boolean),
});
export type MorningBriefSchedulePolicyPatch = typeof MorningBriefSchedulePolicyPatch.Type;

export const MorningBriefAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  lane: TaskLane,
});
export type MorningBriefAction = typeof MorningBriefAction.Type;

export const MorningBriefProjectPulse = Schema.Struct({
  projectId: ProjectId,
  projectName: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  branch: Schema.String,
  commitsLast24h: NonNegativeInt,
  dirtyFileCount: NonNegativeInt,
  recentSubjects: Schema.Array(Schema.String),
  openBoardCards: NonNegativeInt,
});
export type MorningBriefProjectPulse = typeof MorningBriefProjectPulse.Type;

export const MorningBriefMode = Schema.Literals(["local-llm", "deterministic-offline"]);
export type MorningBriefMode = typeof MorningBriefMode.Type;

export const MorningBriefTeamworkGuestItem = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  ownerHandle: TrimmedNonEmptyString,
  agentDisplayName: TrimmedNonEmptyString,
  accessTier: Schema.Literals(["L0", "L1", "L2", "L3", "L4"]),
  branchName: TrimmedNonEmptyString,
  status: Schema.Literals(["active", "frozen", "revoked"]),
});
export type MorningBriefTeamworkGuestItem = typeof MorningBriefTeamworkGuestItem.Type;

export const MorningBriefTeamworkEscalationItem = Schema.Struct({
  escalationId: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  callerHandle: TrimmedNonEmptyString,
  question: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
export type MorningBriefTeamworkEscalationItem = typeof MorningBriefTeamworkEscalationItem.Type;

export const MorningBriefTeamworkCommitItem = Schema.Struct({
  projectName: TrimmedNonEmptyString,
  commitSha: TrimmedNonEmptyString,
  subject: TrimmedNonEmptyString,
  agents: Schema.Array(TrimmedNonEmptyString),
  operatorHandle: Schema.NullOr(TrimmedNonEmptyString),
  delegatedByHandle: Schema.NullOr(TrimmedNonEmptyString),
});
export type MorningBriefTeamworkCommitItem = typeof MorningBriefTeamworkCommitItem.Type;

export const MorningBriefTeamworkReport = Schema.Struct({
  questionsDeflectedLast24h: NonNegativeInt,
  pendingEscalationsCount: NonNegativeInt,
  activeGuestWorktreesCount: NonNegativeInt,
  summary: Schema.String,
  activeGuestWorktrees: Schema.Array(MorningBriefTeamworkGuestItem),
  pendingEscalations: Schema.Array(MorningBriefTeamworkEscalationItem),
  attributedCommits: Schema.Array(MorningBriefTeamworkCommitItem),
});
export type MorningBriefTeamworkReport = typeof MorningBriefTeamworkReport.Type;

export const MorningBriefOvernightRunItem = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  status: PersistentSessionStatus,
  branchName: Schema.optional(TrimmedNonEmptyString),
  commitsCount: NonNegativeInt,
  verificationPassed: Schema.NullOr(Schema.Boolean),
  verificationSummary: Schema.String,
  artifactPaths: Schema.Array(TrimmedNonEmptyString),
  openQuestions: Schema.Array(Schema.String),
});
export type MorningBriefOvernightRunItem = typeof MorningBriefOvernightRunItem.Type;

export const MorningBriefSnapshot = Schema.Struct({
  briefId: TrimmedNonEmptyString,
  generatedAt: IsoDateTime,
  dismissedAt: Schema.NullOr(IsoDateTime),
  mode: MorningBriefMode,
  modelUsed: Schema.NullOr(TrimmedNonEmptyString),
  engine: Schema.NullOr(TrimmedNonEmptyString),
  /** Hard $0 guarantee: morning briefs never incur cloud API charges. */
  costUsd: Schema.Literal(0),
  headline: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  projects: Schema.Array(MorningBriefProjectPulse),
  actions: Schema.Array(MorningBriefAction),
  durationMs: NonNegativeNumber,
  unloadedAfterRun: Schema.Boolean,
  /** Diagnostic reason when offline deterministic fallback occurred; `null` on live local-llm runs. */
  fallbackReason: Schema.optional(Schema.NullOr(Schema.String)),
  /** Dedicated Teamwork report surface (RFC-001: split Personal | Teamwork digest). */
  teamwork: Schema.optional(MorningBriefTeamworkReport),
  /** Digest of recent Overnight / Persistent Mode runs from the last 24h. */
  overnightRuns: Schema.optional(Schema.Array(MorningBriefOvernightRunItem)),
});
export type MorningBriefSnapshot = typeof MorningBriefSnapshot.Type;

export const MorningBriefStateResponse = Schema.Struct({
  policy: MorningBriefSchedulePolicy,
  latest: Schema.NullOr(MorningBriefSnapshot),
});
export type MorningBriefStateResponse = typeof MorningBriefStateResponse.Type;

export const MorningBriefGenerateNowInput = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
});
export type MorningBriefGenerateNowInput = typeof MorningBriefGenerateNowInput.Type;

export const MorningBriefDismissInput = Schema.Struct({
  briefId: Schema.optional(TrimmedNonEmptyString),
});
export type MorningBriefDismissInput = typeof MorningBriefDismissInput.Type;

export class MorningBriefError extends Schema.TaggedError<MorningBriefError>()(
  "MorningBriefError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const WsMorningBriefGetLatestRpc = Rpc.make(MORNING_BRIEF_WS_METHODS.morningBriefGetLatest, {
  payload: Schema.Struct({}),
  success: MorningBriefStateResponse,
  error: Schema.Union([MorningBriefError, EnvironmentAuthorizationError]),
});

export const WsMorningBriefGenerateNowRpc = Rpc.make(
  MORNING_BRIEF_WS_METHODS.morningBriefGenerateNow,
  {
    payload: MorningBriefGenerateNowInput,
    success: MorningBriefStateResponse,
    error: Schema.Union([MorningBriefError, EnvironmentAuthorizationError]),
  },
);

export const WsMorningBriefUpdatePolicyRpc = Rpc.make(
  MORNING_BRIEF_WS_METHODS.morningBriefUpdatePolicy,
  {
    payload: MorningBriefSchedulePolicyPatch,
    success: MorningBriefStateResponse,
    error: Schema.Union([MorningBriefError, EnvironmentAuthorizationError]),
  },
);

export const WsMorningBriefDismissRpc = Rpc.make(MORNING_BRIEF_WS_METHODS.morningBriefDismiss, {
  payload: MorningBriefDismissInput,
  success: MorningBriefStateResponse,
  error: Schema.Union([MorningBriefError, EnvironmentAuthorizationError]),
});
