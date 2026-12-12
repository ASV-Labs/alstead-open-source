import { describe, expect, it } from "vite-plus/test";

import {
  nextThreadListHistoryIndex,
  readPhoneLayout,
  resolveThreadListBackAction,
} from "./phoneNavigation";

// A viewport that answers width queries the way a browser does.
function viewportOfWidth(width: number): Pick<Window, "matchMedia"> {
  return {
    matchMedia: (query: string) => {
      const maxWidth = /\(max-width: (\d+)px\)/.exec(query);
      return { matches: maxWidth !== null && width <= Number(maxWidth[1]) } as MediaQueryList;
    },
  };
}

describe("reading the phone layout at decision time", () => {
  it("reads a phone-width browser as the phone layout", () => {
    expect(readPhoneLayout(viewportOfWidth(411), false)).toBe(true);
  });

  it("keeps tablets and desktop browsers on the sidebar layout", () => {
    expect(readPhoneLayout(viewportOfWidth(768), false)).toBe(false);
    expect(readPhoneLayout(viewportOfWidth(1280), false)).toBe(false);
  });

  it("keeps the desktop app on the sidebar layout at any width", () => {
    expect(readPhoneLayout(viewportOfWidth(411), true)).toBe(false);
  });
});

// Replays router history indexes through the tracker, the way the app shell sees them.
function track(visits: ReadonlyArray<{ index: number; isThreadList: boolean }>) {
  return visits.reduce<number | null>(
    (recorded, visit) => nextThreadListHistoryIndex(recorded, visit),
    null,
  );
}

describe("phone thread list back navigation", () => {
  it("steps back through history when the thread was opened from the list", () => {
    const recorded = track([
      { index: 0, isThreadList: true },
      { index: 1, isThreadList: false },
    ]);
    expect(resolveThreadListBackAction(recorded, 1)).toBe("history-back");
  });

  it("replaces a deep-linked thread with the list", () => {
    const recorded = track([{ index: 0, isThreadList: false }]);
    expect(resolveThreadListBackAction(recorded, 0)).toBe("replace-with-list");
  });

  it("replaces the thread when another thread sits between it and the list", () => {
    const recorded = track([
      { index: 0, isThreadList: true },
      { index: 1, isThreadList: false },
      { index: 2, isThreadList: false },
    ]);
    expect(resolveThreadListBackAction(recorded, 2)).toBe("replace-with-list");
  });

  it("keeps the list entry across a draft promoted in place", () => {
    const recorded = track([
      { index: 3, isThreadList: true },
      { index: 4, isThreadList: false },
      // The draft route is replaced by its server thread at the same index.
      { index: 4, isThreadList: false },
    ]);
    expect(resolveThreadListBackAction(recorded, 4)).toBe("history-back");
  });

  it("forgets the list once its entry is replaced by another page", () => {
    const recorded = track([
      { index: 2, isThreadList: true },
      // Something replaced the list entry, e.g. a narrow window widened past the phone layout.
      { index: 2, isThreadList: false },
      { index: 3, isThreadList: false },
    ]);
    expect(resolveThreadListBackAction(recorded, 3)).toBe("replace-with-list");
  });

  it("follows the list to its newest entry", () => {
    const recorded = track([
      { index: 0, isThreadList: true },
      { index: 1, isThreadList: false },
      // Settings' Back pushes the list again rather than popping.
      { index: 2, isThreadList: true },
      { index: 3, isThreadList: false },
    ]);
    expect(resolveThreadListBackAction(recorded, 3)).toBe("history-back");
  });
});
