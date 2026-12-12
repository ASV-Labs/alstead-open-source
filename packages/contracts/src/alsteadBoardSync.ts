import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Board sync with Alstead Online.
 *
 * Every card has one home: the Board it was filed on. This computer's cards show on the Alstead
 * Online Board, and Alstead Online's cards show here. Accept or Send back works from either side;
 * the answer goes to the card's home. Off until the owner pastes a Board sync key from Alstead
 * Online, so Workshop sends nothing anywhere by default.
 */

/** An Alstead Online card as this computer shows it. */
export const AlsteadBoardCard = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  doneWhen: Schema.String,
  status: Schema.Literals(["today", "doing", "waiting_you", "waiting_agent", "done"]),
  waitReason: Schema.NullOr(Schema.String),
  agentName: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
export type AlsteadBoardCard = typeof AlsteadBoardCard.Type;

export const AlsteadBoardSyncStatus = Schema.Struct({
  configured: Schema.Boolean,
  alsteadUrl: Schema.NullOr(Schema.String),
  computer: Schema.NullOr(Schema.String),
  /** Epoch ms of the last sync that went through. */
  lastSyncAt: Schema.NullOr(NonNegativeInt),
  lastError: Schema.NullOr(Schema.String),
  alsteadCards: Schema.Array(AlsteadBoardCard),
});
export type AlsteadBoardSyncStatus = typeof AlsteadBoardSyncStatus.Type;

export const AlsteadBoardSyncStatusInput = Schema.Struct({});

export const AlsteadBoardSyncConfigureInput = Schema.Struct({
  /** The Alstead Online address, e.g. https://alstead.asv-labs.com. */
  alsteadUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** Shown on the Alstead Online Board as "Workshop · <computer>". */
  computer: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  /** The Board sync key from Alstead Online. Stored as a server secret; never sent back. */
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
});
export type AlsteadBoardSyncConfigureInput = typeof AlsteadBoardSyncConfigureInput.Type;

export const AlsteadBoardSyncClearInput = Schema.Struct({});

export const AlsteadBoardSyncDecideInput = Schema.Struct({
  cardId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  decision: Schema.Literals(["accept", "send_back"]),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
});
export type AlsteadBoardSyncDecideInput = typeof AlsteadBoardSyncDecideInput.Type;

export class AlsteadBoardSyncError extends Schema.TaggedError<AlsteadBoardSyncError>()(
  "AlsteadBoardSyncError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
