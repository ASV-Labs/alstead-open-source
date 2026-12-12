import { describe, expect, it } from "vite-plus/test";

import {
  ASLEEP_WINDOW_MS,
  computerStatusText,
  formatLastSeen,
  relayComputerStatus,
} from "./computerStatus";

const NOW = new Date(2026, 10, 8, 18, 0).getTime();

function offline(lastSeenAt: string | undefined, offlineReason: string | null = null) {
  return relayComputerStatus({
    availability: "offline",
    status: null,
    lastSeenAt,
    offlineReason,
    error: null,
    nowMs: NOW,
  });
}

describe("relayComputerStatus", () => {
  it("is asleep when the relay reached it within the window", () => {
    const seen = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();
    expect(offline(seen)).toEqual({ kind: "asleep", lastSeenAt: new Date(seen) });
    expect(offline(new Date(NOW - ASLEEP_WINDOW_MS).toISOString()).kind).toBe("asleep");
  });

  it("is offline with no recent contact, an unknown last-seen, or an older relay", () => {
    expect(offline(new Date(NOW - ASLEEP_WINDOW_MS - 1).toISOString())).toEqual({
      kind: "offline",
      reason: null,
    });
    expect(offline(undefined)).toEqual({ kind: "offline", reason: null });
    expect(offline("not a date")).toEqual({ kind: "offline", reason: null });
  });

  it("is offline with the relay's reason even when seen recently", () => {
    expect(offline(new Date(NOW - 1000).toISOString(), "Update Workshop.")).toEqual({
      kind: "offline",
      reason: "Update Workshop.",
    });
  });

  it("passes through online, checking and lookup errors", () => {
    const base = { status: null, lastSeenAt: undefined, offlineReason: null, nowMs: NOW };
    expect(relayComputerStatus({ ...base, availability: "online", error: null })).toEqual({
      kind: "online",
    });
    expect(relayComputerStatus({ ...base, availability: "checking", error: null })).toEqual({
      kind: "checking",
    });
    expect(
      relayComputerStatus({ ...base, availability: "error", error: "Relay said no." }),
    ).toEqual({ kind: "unknown", error: "Relay said no." });
  });
});

describe("formatLastSeen", () => {
  it("names the day only when it is not today", () => {
    const today = new Date(2026, 10, 8, 9, 5);
    const yesterday = new Date(2026, 10, 7, 9, 5);
    const thisWeek = new Date(2026, 10, 4, 9, 5);
    const earlier = new Date(2026, 9, 20, 9, 5);
    expect(formatLastSeen(today, NOW)).not.toMatch(/ at /);
    expect(formatLastSeen(yesterday, NOW)).toMatch(/^yesterday at /);
    expect(formatLastSeen(thisWeek, NOW)).toMatch(/^Wednesday at /);
    expect(formatLastSeen(earlier, NOW)).toMatch(/^Oct 20 at /);
  });
});

describe("computerStatusText", () => {
  it("uses plain words for each state", () => {
    expect(computerStatusText({ kind: "online" }, NOW)).toBe("Online");
    expect(computerStatusText({ kind: "offline", reason: null }, NOW)).toBe("Offline");
    expect(
      computerStatusText({ kind: "asleep", lastSeenAt: new Date(2026, 10, 8, 9, 5) }, NOW),
    ).toMatch(/^Asleep · last seen /);
  });
});
