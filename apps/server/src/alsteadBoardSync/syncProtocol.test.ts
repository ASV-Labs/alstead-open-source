import type { AgentBoardSnapshot } from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isRetryableSyncError,
  mcpEndpoint,
  parseSyncReply,
  reviewsToApply,
  syncErrorText,
  syncRequestBody,
  toSyncCards,
} from "./syncProtocol.ts";

const card = (over: Record<string, unknown>) => ({
  id: "card_1",
  projectId: "proj_1",
  title: "Build the notes list",
  doneWhen: "It renders",
  notes: "",
  agentId: "agent_gina",
  status: "waiting",
  waitingOn: { type: "you", reason: "review", message: "Ready for review" },
  updatedAt: "2026-12-05T18:00:00.000Z",
  ...over,
});

// Only the fields sync reads; the rest of the board shape doesn't matter here.
const snapshot = (cards: ReturnType<typeof card>[]) =>
  ({
    agents: [{ id: "agent_gina", name: "Gina" }],
    cards,
  }) as unknown as AgentBoardSnapshot;

const reply = (value: unknown, isError = false) => ({
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    isError,
  },
});

describe("Board sync protocol", () => {
  it("sends every card that isn't archived, with the agent's name and why it waits", () => {
    const cards = toSyncCards(
      snapshot([
        card({}),
        card({ id: "card_2", status: "doing", waitingOn: null, notes: "  " }),
        card({ id: "card_3", status: "archived", waitingOn: null }),
        card({ id: "card_4", status: "waiting", waitingOn: { type: "card", cardId: "card_1" } }),
      ]),
    );
    expect(cards.map((c) => c.id)).toEqual(["card_1", "card_2", "card_4"]);
    expect(cards[0]).toMatchObject({
      status: "waiting",
      waitingOnYou: "review",
      waitingMessage: "Ready for review",
      agentName: "Gina",
    });
    expect(cards[1]).not.toHaveProperty("notes");
    // Waiting on another card isn't waiting on you.
    expect(cards[2]?.waitingOnYou).toBeNull();
  });

  it("only sends decisions when there are some", () => {
    const body = syncRequestBody({ computer: "MacBook", cards: [], decisions: [] });
    expect(body.params.name).toBe("board__sync");
    expect(body.params.arguments).not.toHaveProperty("decisions");
    const withOne = syncRequestBody({
      computer: "MacBook",
      cards: [],
      decisions: [{ cardId: "crd_1", kind: "accept" }],
    });
    expect(withOne.params.arguments).toHaveProperty("decisions");
  });

  it("reads Alstead Online's reply and drops anything malformed", () => {
    const parsed = parseSyncReply(
      reply({
        ok: true,
        decisions: [
          { cardId: "card_1", kind: "send_back", note: "Add the empty state" },
          { cardId: "card_2", kind: "delete" },
        ],
        applied: [{ cardId: "crd_1", ok: false, error: "nothing_to_accept" }],
        alsteadCards: [
          {
            id: "crd_1",
            title: "Write the spec",
            doneWhen: "One page",
            status: "waiting_you",
            waitReason: "review",
            agentName: "Cletus",
            updatedAt: "x",
          },
          { id: "crd_2", title: "Bad", status: "flying" },
        ],
      }),
    );
    expect(parsed.decisions).toEqual([
      { cardId: "card_1", kind: "send_back", note: "Add the empty state" },
    ]);
    expect(parsed.applied).toEqual([{ cardId: "crd_1", ok: false, error: "nothing_to_accept" }]);
    expect(parsed.alsteadCards.map((c) => c.id)).toEqual(["crd_1"]);
    expect(parsed.alsteadCards[0]?.agentName).toBe("Cletus");
  });

  it("turns refusals into plain words", () => {
    expect(() => parseSyncReply(reply("board:sync_key_bound_to_agent", true))).toThrow(
      "That's an agent's key",
    );
    expect(() => parseSyncReply({ error: { message: "unauthorized" } })).toThrow("unauthorized");
    expect(() => parseSyncReply({})).toThrow("can't read");
    expect(syncErrorText("missing_scope:board_sync")).toContain("doesn't have Board sync");
  });

  it("applies an answer only to a card here that still waits for review", () => {
    const board = snapshot([card({}), card({ id: "card_2", status: "doing", waitingOn: null })]);
    expect(
      reviewsToApply(board, [
        { cardId: "card_1", kind: "send_back", note: "Add the empty state" },
        { cardId: "card_2", kind: "accept" },
        { cardId: "card_gone", kind: "accept" },
      ]),
    ).toEqual([{ id: "card_1", decision: "send_back", note: "Add the empty state" }]);
  });

  it("builds the MCP address and refuses anything but https, except http on localhost", () => {
    expect(mcpEndpoint("https://alstead.asv-labs.com/board")).toBe(
      "https://alstead.asv-labs.com/api/plane/mcp",
    );
    expect(() => mcpEndpoint("file:///etc/passwd")).toThrow("https://");
    // The key is a bearer token: never in clear text off this computer.
    expect(() => mcpEndpoint("http://alstead.asv-labs.com")).toThrow("https://");
    expect(mcpEndpoint("http://localhost:3000")).toBe("http://localhost:3000/api/plane/mcp");
    expect(() => mcpEndpoint("https://me:pw@alstead.example")).toThrow("sign-in");
  });

  it("throws a readable error on JSON null, primitive, or array reply payloads", () => {
    for (const payload of ["null", "42", '"hi"', "true", "[]"]) {
      expect(() => parseSyncReply(reply(payload))).toThrow("can't read");
    }
  });

  it("classifies transient vs permanent sync errors", () => {
    expect(isRetryableSyncError("store_unavailable")).toBe(true);
    expect(isRetryableSyncError("board:store_unavailable")).toBe(true);
    expect(isRetryableSyncError("rate_limited")).toBe(true);
    expect(isRetryableSyncError("nothing_to_accept")).toBe(false);
    expect(isRetryableSyncError(undefined)).toBe(false);
  });
});
