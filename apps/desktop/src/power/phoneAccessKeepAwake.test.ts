import { describe, expect, it } from "vite-plus/test";

import { makePhoneAccessKeepAwake, shouldKeepAwake } from "./phoneAccessKeepAwake.ts";

function fakeBlocker() {
  let nextId = 1;
  const active = new Set<number>();
  const calls: Array<string> = [];
  return {
    active,
    calls,
    api: {
      start: (type: "prevent-app-suspension") => {
        const id = nextId++;
        active.add(id);
        calls.push(`start:${type}`);
        return id;
      },
      stop: (id: number) => {
        active.delete(id);
        calls.push(`stop:${id}`);
      },
      isStarted: (id: number) => active.has(id),
    },
  };
}

describe("shouldKeepAwake", () => {
  it("holds only when reachable, wanted, and on AC power", () => {
    for (const reachable of [false, true]) {
      for (const keepAwake of [false, true]) {
        for (const onAC of [false, true]) {
          expect(shouldKeepAwake({ reachable, keepAwake, onAC })).toBe(
            reachable && keepAwake && onAC,
          );
        }
      }
    }
  });
});

describe("makePhoneAccessKeepAwake", () => {
  it("holds nothing until the renderer reports Use from your phone is on", () => {
    const blocker = fakeBlocker();
    const keepAwake = makePhoneAccessKeepAwake(blocker.api, true);
    expect(keepAwake.state().holding).toBe(false);
    expect(blocker.calls).toEqual([]);
  });

  it("holds one blocker while on AC and releases it on battery", () => {
    const blocker = fakeBlocker();
    const keepAwake = makePhoneAccessKeepAwake(blocker.api, true);

    expect(keepAwake.configure({ reachable: true, keepAwake: true }).holding).toBe(true);
    // A repeated report does not stack a second blocker.
    keepAwake.configure({ reachable: true, keepAwake: true });
    expect(blocker.active.size).toBe(1);

    expect(keepAwake.setOnAC(false).holding).toBe(false);
    expect(blocker.active.size).toBe(0);

    expect(keepAwake.setOnAC(true).holding).toBe(true);
    expect(blocker.calls).toEqual([
      "start:prevent-app-suspension",
      "stop:1",
      "start:prevent-app-suspension",
    ]);
  });

  it("does not hold on battery even when wanted", () => {
    const blocker = fakeBlocker();
    const keepAwake = makePhoneAccessKeepAwake(blocker.api, false);
    expect(keepAwake.configure({ reachable: true, keepAwake: true }).holding).toBe(false);
    expect(blocker.calls).toEqual([]);
  });

  it("releases when the toggle goes off, the preference goes off, or the app quits", () => {
    const blocker = fakeBlocker();
    const keepAwake = makePhoneAccessKeepAwake(blocker.api, true);

    keepAwake.configure({ reachable: true, keepAwake: true });
    expect(keepAwake.configure({ reachable: false, keepAwake: true }).holding).toBe(false);

    keepAwake.configure({ reachable: true, keepAwake: true });
    expect(keepAwake.configure({ reachable: true, keepAwake: false }).holding).toBe(false);

    keepAwake.configure({ reachable: true, keepAwake: true });
    keepAwake.release();
    expect(keepAwake.state().holding).toBe(false);
    expect(blocker.active.size).toBe(0);
  });

  it("starts again when the system dropped the blocker on its own", () => {
    const blocker = fakeBlocker();
    const keepAwake = makePhoneAccessKeepAwake(blocker.api, true);
    keepAwake.configure({ reachable: true, keepAwake: true });
    blocker.active.clear();
    expect(keepAwake.configure({ reachable: true, keepAwake: true }).holding).toBe(true);
    expect(blocker.active.size).toBe(1);
  });
});
