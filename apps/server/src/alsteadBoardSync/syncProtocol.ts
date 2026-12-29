import type {
  AgentBoardSnapshot,
  AlsteadBoardCard,
  BoardCardReviewInput,
} from "@alstead/contracts";

/**
 * The wire half of Board sync with Alstead Online, kept pure so it can be tested without a
 * network. Alstead Online's `board__sync` MCP tool is the other side
 * (asv-agent-operations: packages/plane/src/boardMirror.ts).
 */

export type SyncCard = {
  readonly id: string;
  readonly title: string;
  readonly doneWhen: string;
  readonly notes?: string;
  readonly status: "today" | "doing" | "waiting" | "done";
  readonly waitingOnYou: "start" | "review" | "failed" | "blocked" | null;
  readonly waitingMessage: string | null;
  readonly agentName: string | null;
  readonly updatedAt: string;
};

export type PendingDecision = {
  readonly cardId: string;
  readonly kind: "accept" | "send_back";
  readonly note?: string;
};

export type SyncReply = {
  readonly decisions: ReadonlyArray<PendingDecision>;
  readonly applied: ReadonlyArray<{
    readonly cardId: string;
    readonly ok: boolean;
    readonly error?: string;
  }>;
  readonly alsteadCards: ReadonlyArray<AlsteadBoardCard>;
};

/** Every card on this computer's Board that isn't archived, in the shape Alstead Online takes. */
export function toSyncCards(snapshot: AgentBoardSnapshot): SyncCard[] {
  const agentNames = new Map(snapshot.agents.map((agent) => [agent.id, agent.name]));
  return snapshot.cards
    .filter((card) => card.status !== "archived")
    .map((card) => {
      const waiting =
        card.status === "waiting" && card.waitingOn?.type === "you" ? card.waitingOn : null;
      return {
        id: card.id,
        title: card.title,
        doneWhen: card.doneWhen,
        ...(card.notes.trim() ? { notes: card.notes } : {}),
        status: card.status as SyncCard["status"],
        waitingOnYou: waiting ? waiting.reason : null,
        waitingMessage: waiting && waiting.message.trim() ? waiting.message : null,
        agentName: card.agentId ? (agentNames.get(card.agentId) ?? null) : null,
        updatedAt: card.updatedAt,
      };
    });
}

/** The JSON-RPC body for one sync. */
export function syncRequestBody(input: {
  readonly computer: string;
  readonly cards: ReadonlyArray<SyncCard>;
  readonly decisions: ReadonlyArray<PendingDecision>;
}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "board__sync",
      arguments: {
        computer: input.computer,
        cards: input.cards,
        ...(input.decisions.length > 0 ? { decisions: input.decisions } : {}),
      },
    },
  };
}

const ALSTEAD_STATUSES = new Set(["today", "doing", "waiting_you", "waiting_agent", "done"]);

export const RETRYABLE_SYNC_ERRORS: ReadonlySet<string> = new Set([
  "store_unavailable",
  "timeout",
  "temporarily_unavailable",
  "rate_limited",
  "busy",
  "internal_error",
]);

export function isRetryableSyncError(error: string | undefined): boolean {
  if (error === undefined) return false;
  const bare = error.replace(/^board:/, "");
  return RETRYABLE_SYNC_ERRORS.has(bare);
}

/** Reads Alstead Online's reply. Throws with a readable message on anything unexpected. */
export function parseSyncReply(body: unknown): SyncReply {
  const rpc = body as {
    error?: { message?: unknown };
    result?: { isError?: boolean; content?: { text?: unknown }[] };
  };
  if (rpc?.error) throw new Error(String(rpc.error.message ?? "Alstead Online refused the sync."));
  const text = rpc?.result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error("Alstead Online sent a reply Workshop can't read.");
  if (rpc.result?.isError) throw new Error(syncErrorText(text));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Alstead Online sent a reply Workshop can't read.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Alstead Online sent a reply Workshop can't read.");
  }
  const value = parsed as {
    decisions?: unknown;
    applied?: unknown;
    alsteadCards?: unknown;
  };
  const decisions = (Array.isArray(value.decisions) ? value.decisions : []).flatMap((raw) => {
    const d = raw as { cardId?: unknown; kind?: unknown; note?: unknown };
    if (typeof d.cardId !== "string" || (d.kind !== "accept" && d.kind !== "send_back")) return [];
    return [
      {
        cardId: d.cardId,
        kind: d.kind,
        ...(typeof d.note === "string" && d.note ? { note: d.note } : {}),
      } satisfies PendingDecision,
    ];
  });
  const applied = (Array.isArray(value.applied) ? value.applied : []).flatMap((raw) => {
    const a = raw as { cardId?: unknown; ok?: unknown; error?: unknown };
    if (typeof a.cardId !== "string" || typeof a.ok !== "boolean") return [];
    return [
      { cardId: a.cardId, ok: a.ok, ...(typeof a.error === "string" ? { error: a.error } : {}) },
    ];
  });
  const alsteadCards = (Array.isArray(value.alsteadCards) ? value.alsteadCards : []).flatMap(
    (raw) => {
      const c = raw as Record<string, unknown>;
      if (
        typeof c.id !== "string" ||
        typeof c.title !== "string" ||
        typeof c.status !== "string" ||
        !ALSTEAD_STATUSES.has(c.status)
      )
        return [];
      return [
        {
          id: c.id,
          title: c.title,
          doneWhen: typeof c.doneWhen === "string" ? c.doneWhen : "",
          status: c.status as AlsteadBoardCard["status"],
          waitReason: typeof c.waitReason === "string" ? c.waitReason : null,
          agentName: typeof c.agentName === "string" ? c.agentName : null,
          updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : "",
        } satisfies AlsteadBoardCard,
      ];
    },
  );
  return { decisions, applied, alsteadCards };
}

/** The owner's answers that still apply here: the card is on this Board and waits for review. */
export function reviewsToApply(
  snapshot: AgentBoardSnapshot,
  decisions: ReadonlyArray<PendingDecision>,
): BoardCardReviewInput[] {
  const byId = new Map(snapshot.cards.map((card) => [card.id as string, card]));
  return decisions.flatMap((decision) => {
    const card = byId.get(decision.cardId);
    if (
      !card ||
      card.status !== "waiting" ||
      card.waitingOn?.type !== "you" ||
      card.waitingOn.reason !== "review"
    )
      return [];
    return [
      {
        id: card.id,
        decision: decision.kind,
        ...(decision.note ? { note: decision.note } : {}),
      },
    ];
  });
}

const SYNC_ERRORS: Record<string, string> = {
  board_closed_in_alpha: "The Board isn't part of the alpha for this Alstead workspace yet.",
  sync_key_has_no_owner: "This key wasn't made by a signed-in owner. Create a new Board sync key.",
  sync_key_bound_to_agent:
    "That's an agent's key. Create a Board sync key on the Workshop page instead.",
  store_unavailable: "Alstead Online's Board is unavailable right now.",
};

export function syncErrorText(code: string): string {
  const bare = code.replace(/^board:/, "");
  if (SYNC_ERRORS[bare]) return SYNC_ERRORS[bare];
  if (/scope/i.test(code))
    return "That key doesn't have Board sync. Create a Board sync key on the Workshop page.";
  return `Alstead Online refused the sync (${bare}).`;
}

/** The MCP endpoint for an Alstead Online address. https only (http for localhost); no credentials in the URL. */
export function mcpEndpoint(alsteadUrl: string): string {
  const url = new URL(alsteadUrl);
  // The key travels as a bearer token, so only https leaves this computer; plain http is for a
  // local Alstead under development.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new Error("The Alstead address must start with https://.");
  if (url.username || url.password) throw new Error("The Alstead address can't include a sign-in.");
  return new URL("/api/plane/mcp", url.origin).toString();
}
