import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * Alstead agents and their work board.
 *
 * An agent is a named teammate (face, name, one-line job) bound to a provider
 * instance and model. Work reaches it only as a card on the board; the server
 * wakes an agent when it has a ready card and runs that card as an ordinary
 * Workshop thread. Nothing polls and nothing runs on an empty board.
 */

export const AgentId = TrimmedNonEmptyString.pipe(Schema.brand("AgentId"));
export type AgentId = typeof AgentId.Type;
export const BoardCardId = TrimmedNonEmptyString.pipe(Schema.brand("BoardCardId"));
export type BoardCardId = typeof BoardCardId.Type;

/**
 * How much an agent asks before acting: the three Workshop permission modes
 * agents use (Supervised, Auto, Full access). Auto-accept edits stays a
 * code-thread mode.
 */
export const AgentPermissionMode = Schema.Literals(["approval-required", "auto", "full-access"]);
export type AgentPermissionMode = typeof AgentPermissionMode.Type;

export const AGENT_BOARD_MAX_CHAIN_DEPTH = 3;
export const AGENT_BOARD_MAX_SENT_BACK = 2;
export const AGENT_BOARD_MAX_BLOCKED = 2;
/** Unfinished cards one agent chat may have out at a time. */
export const AGENT_BOARD_MAX_CHAT_OPEN_CARDS = 12;
/** Cards one agent chat may file in any 24 hours, so a chat that wakes itself can't run away. */
export const AGENT_BOARD_MAX_CHAT_CARDS_PER_DAY = 24;

export const AgentFaceShape = Schema.Literals(["blob", "square", "drop", "peak"]);
export type AgentFaceShape = typeof AgentFaceShape.Type;

export const AgentFace = Schema.Struct({
  shape: AgentFaceShape,
  color: TrimmedNonEmptyString.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  imageUrl: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type AgentFace = typeof AgentFace.Type;

/**
 * The thread where a person talks to an agent about one project. From it the agent can read the
 * board and hand cards to other agents; it is told when those cards finish.
 */
export const AgentChat = Schema.Struct({ projectId: ProjectId, threadId: ThreadId });
export type AgentChat = typeof AgentChat.Type;

export const Agent = Schema.Struct({
  id: AgentId,
  name: TrimmedNonEmptyString,
  /** One line, shown as "Name · Job". */
  job: TrimmedNonEmptyString,
  /** Standing instructions prepended to every card the agent runs. */
  instructions: Schema.String,
  face: AgentFace,
  modelSelection: ModelSelection,
  defaultPermissionMode: AgentPermissionMode,
  /** Projects the agent works on. Auto pickup only looks here. */
  projectIds: Schema.Array(ProjectId),
  /** Takes unassigned Today cards in its projects when idle. */
  autoPickup: Schema.Boolean,
  paused: Schema.Boolean,
  retired: Schema.Boolean,
  templateKey: Schema.NullOr(Schema.String),
  /** One chat per project, made the first time someone opens it. Absent on agents saved before chats. */
  chats: Schema.optional(Schema.Array(AgentChat)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Agent = typeof Agent.Type;

export const BoardCardStatus = Schema.Literals(["today", "doing", "waiting", "done", "archived"]);
export type BoardCardStatus = typeof BoardCardStatus.Type;

/** Why a card in Waiting is waiting. Waiting never runs a provider. */
export const BoardCardWaitingOn = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("you"),
    reason: Schema.Literals(["start", "review", "failed", "blocked"]),
    message: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("card"), cardId: BoardCardId }),
]);
export type BoardCardWaitingOn = typeof BoardCardWaitingOn.Type;

export const BoardCardFiledBy = Schema.Union([
  Schema.Struct({ type: Schema.Literal("user") }),
  Schema.Struct({ type: Schema.Literal("agent"), agentId: AgentId }),
]);
export type BoardCardFiledBy = typeof BoardCardFiledBy.Type;

export const BoardCardRunStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
export type BoardCardRunStatus = typeof BoardCardRunStatus.Type;

export const BoardCard = Schema.Struct({
  id: BoardCardId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  doneWhen: TrimmedNonEmptyString,
  notes: Schema.String,
  agentId: Schema.NullOr(AgentId),
  status: BoardCardStatus,
  waitingOn: Schema.NullOr(BoardCardWaitingOn),
  /** Card-level override; null inherits the project, then the agent. */
  permissionMode: Schema.NullOr(AgentPermissionMode),
  /** Set when a Supervised card was started by the user. */
  startApproved: Schema.Boolean,
  parentCardId: Schema.NullOr(BoardCardId),
  /** 0 for a card filed by a person; +1 for each agent-to-agent hop. */
  chainDepth: Schema.Int,
  sentBackCount: Schema.Int,
  blockedCount: Schema.Int,
  /** The Workshop thread the card runs in; reused when it is sent back. */
  threadId: Schema.NullOr(ThreadId),
  lastRunStatus: Schema.NullOr(BoardCardRunStatus),
  filedBy: BoardCardFiledBy,
  /** The agent chat that handed this card out. It gets a message when the card finishes. */
  reportToThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type BoardCard = typeof BoardCard.Type;

export const BoardProjectSetting = Schema.Struct({
  projectId: ProjectId,
  permissionMode: Schema.NullOr(AgentPermissionMode),
});
export type BoardProjectSetting = typeof BoardProjectSetting.Type;

export const AgentBoardSnapshot = Schema.Struct({
  agents: Schema.Array(Agent),
  cards: Schema.Array(BoardCard),
  projectSettings: Schema.Array(BoardProjectSetting),
});
export type AgentBoardSnapshot = typeof AgentBoardSnapshot.Type;

export const AgentBoardSnapshotInput = Schema.Struct({});
export type AgentBoardSnapshotInput = typeof AgentBoardSnapshotInput.Type;

export const AgentUpsertInput = Schema.Struct({
  id: Schema.optional(AgentId),
  name: TrimmedNonEmptyString,
  job: TrimmedNonEmptyString,
  instructions: Schema.optional(Schema.String),
  face: AgentFace,
  modelSelection: ModelSelection,
  defaultPermissionMode: AgentPermissionMode,
  projectIds: Schema.Array(ProjectId),
  autoPickup: Schema.optional(Schema.Boolean),
  templateKey: Schema.optional(Schema.NullOr(Schema.String)),
});
export type AgentUpsertInput = typeof AgentUpsertInput.Type;

export const AgentSetPausedInput = Schema.Struct({ id: AgentId, paused: Schema.Boolean });
export type AgentSetPausedInput = typeof AgentSetPausedInput.Type;

export const AgentRetireInput = Schema.Struct({ id: AgentId });
export type AgentRetireInput = typeof AgentRetireInput.Type;

/** Opens the agent's chat for a project, starting it if there isn't one. */
export const AgentOpenChatInput = Schema.Struct({ id: AgentId, projectId: ProjectId });
export type AgentOpenChatInput = typeof AgentOpenChatInput.Type;

export const BoardCardCreateInput = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  doneWhen: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
  agentId: Schema.optional(Schema.NullOr(AgentId)),
  permissionMode: Schema.optional(Schema.NullOr(AgentPermissionMode)),
});
export type BoardCardCreateInput = typeof BoardCardCreateInput.Type;

export const BoardCardUpdateInput = Schema.Struct({
  id: BoardCardId,
  title: Schema.optional(TrimmedNonEmptyString),
  doneWhen: Schema.optional(TrimmedNonEmptyString),
  notes: Schema.optional(Schema.String),
  agentId: Schema.optional(Schema.NullOr(AgentId)),
  permissionMode: Schema.optional(Schema.NullOr(AgentPermissionMode)),
});
export type BoardCardUpdateInput = typeof BoardCardUpdateInput.Type;

/** Moves a person can make directly. Doing and Waiting are set by the server. */
export const BoardCardMoveInput = Schema.Struct({
  id: BoardCardId,
  status: Schema.Literals(["today", "done", "archived"]),
});
export type BoardCardMoveInput = typeof BoardCardMoveInput.Type;

export const BoardCardStartInput = Schema.Struct({ id: BoardCardId });
export type BoardCardStartInput = typeof BoardCardStartInput.Type;

export const BoardCardReviewInput = Schema.Struct({
  id: BoardCardId,
  decision: Schema.Literals(["accept", "send_back"]),
  note: Schema.optional(Schema.String),
});
export type BoardCardReviewInput = typeof BoardCardReviewInput.Type;

export const BoardProjectSetModeInput = Schema.Struct({
  projectId: ProjectId,
  permissionMode: Schema.NullOr(AgentPermissionMode),
});
export type BoardProjectSetModeInput = typeof BoardProjectSetModeInput.Type;

/** Agent-to-agent: the calling agent's card asks another agent for help. */
export const BoardFileCardInput = Schema.Struct({
  fromCardId: BoardCardId,
  forAgentName: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  doneWhen: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
});
export type BoardFileCardInput = typeof BoardFileCardInput.Type;

/** From an agent's chat: hand a card to another agent on the chat's project. */
export const BoardAssignCardInput = Schema.Struct({
  forAgentName: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  doneWhen: TrimmedNonEmptyString,
  notes: Schema.optional(Schema.String),
});
export type BoardAssignCardInput = typeof BoardAssignCardInput.Type;

/** What an agent sees when it reads the board: its project's agents and cards. */
export const BoardReadResult = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      job: Schema.String,
      state: Schema.Literals(["idle", "working", "paused"]),
      workingOn: Schema.NullOr(Schema.String),
    }),
  ),
  cards: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      doneWhen: Schema.String,
      status: BoardCardStatus,
      agent: Schema.NullOr(Schema.String),
      waitingOn: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(ThreadId),
      lastRunStatus: Schema.NullOr(BoardCardRunStatus),
    }),
  ),
});
export type BoardReadResult = typeof BoardReadResult.Type;

/** Every board change a client can make, as one RPC payload. */
export const AgentBoardMutation = Schema.Union([
  Schema.Struct({ type: Schema.Literal("upsertAgent"), input: AgentUpsertInput }),
  Schema.Struct({ type: Schema.Literal("setAgentPaused"), input: AgentSetPausedInput }),
  Schema.Struct({ type: Schema.Literal("retireAgent"), input: AgentRetireInput }),
  Schema.Struct({ type: Schema.Literal("openAgentChat"), input: AgentOpenChatInput }),
  Schema.Struct({ type: Schema.Literal("createCard"), input: BoardCardCreateInput }),
  Schema.Struct({ type: Schema.Literal("updateCard"), input: BoardCardUpdateInput }),
  Schema.Struct({ type: Schema.Literal("moveCard"), input: BoardCardMoveInput }),
  Schema.Struct({ type: Schema.Literal("startCard"), input: BoardCardStartInput }),
  Schema.Struct({ type: Schema.Literal("reviewCard"), input: BoardCardReviewInput }),
  Schema.Struct({ type: Schema.Literal("setProjectMode"), input: BoardProjectSetModeInput }),
]);
export type AgentBoardMutation = typeof AgentBoardMutation.Type;

export const AgentBoardMutationResult = Schema.Struct({ snapshot: AgentBoardSnapshot });
export type AgentBoardMutationResult = typeof AgentBoardMutationResult.Type;

export class AgentBoardError extends Schema.TaggedError<AgentBoardError>()("AgentBoardError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
