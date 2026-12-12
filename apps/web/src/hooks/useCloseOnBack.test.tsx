import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// At the window, browsers run capture listeners before the rest, whatever the registration order.
class FakeWindowEvents {
  private listeners: { listener: (event: Event) => void; capture: boolean }[] = [];
  addEventListener(
    _type: string,
    listener: (event: Event) => void,
    options?: { capture?: boolean },
  ) {
    this.listeners.push({ listener, capture: options?.capture === true });
  }
  removeEventListener(_type: string, listener: (event: Event) => void) {
    this.listeners = this.listeners.filter((entry) => entry.listener !== listener);
  }
  dispatchEvent(event: Event) {
    let stopped = false;
    event.stopImmediatePropagation = () => {
      stopped = true;
    };
    const ordered = [
      ...this.listeners.filter((entry) => entry.capture),
      ...this.listeners.filter((entry) => !entry.capture),
    ];
    for (const entry of ordered) {
      if (stopped) break;
      entry.listener(event);
    }
  }
}

// A stack of entries with the browser's traversal semantics: pushState drops the forward
// entries, and back() moves one step then fires popstate.
class FakeHistory {
  entries: unknown[] = [{ __TSR_index: 0, page: "A" }];
  position = 0;
  events: FakeWindowEvents | null = null;
  get state() {
    return this.entries[this.position];
  }
  pushState(state: unknown) {
    this.entries.splice(this.position + 1, Infinity, state);
    this.position += 1;
  }
  back() {
    this.position -= 1;
    this.events?.dispatchEvent(new Event("popstate"));
  }
}

let fakeHistory: FakeHistory;
let routerPopstates: number;
let events: FakeWindowEvents;
let renderer: ReactTestRenderer | undefined;

async function loadHook(options: { desktopBridge?: boolean } = {}) {
  vi.resetModules();
  events = new FakeWindowEvents();
  fakeHistory = new FakeHistory();
  fakeHistory.events = events;
  routerPopstates = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    history: fakeHistory,
    ...(options.desktopBridge ? { desktopBridge: {} } : {}),
  });
  // The router listens after the hook's capture listener, as it does in the app.
  events.addEventListener("popstate", () => (routerPopstates += 1));
  return (await import("./useCloseOnBack")).useCloseOnBack;
}

async function mount(
  useCloseOnBack: Awaited<ReturnType<typeof loadHook>>,
  props: { active: boolean; onClose: () => void },
) {
  function Overlay(p: typeof props) {
    useCloseOnBack(p.active, p.onClose);
    return null;
  }
  await act(() => {
    renderer = create(<Overlay {...props} />);
  });
  return (next: typeof props) =>
    act(() => {
      renderer?.update(<Overlay {...next} />);
    });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useCloseOnBack", () => {
  it("pushes a marked entry on open and closes the overlay on Back without the router seeing it", async () => {
    const useCloseOnBack = await loadHook();
    const onClose = vi.fn();
    const update = await mount(useCloseOnBack, { active: false, onClose });
    expect(fakeHistory.entries).toHaveLength(1);

    await update({ active: true, onClose });
    expect(fakeHistory.entries).toHaveLength(2);
    expect(fakeHistory.state).toMatchObject({ __TSR_index: 0, page: "A" });
    expect(fakeHistory.state).toHaveProperty("__havenOverlayEntry");

    await act(() => fakeHistory.back());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(routerPopstates).toBe(0);
  });

  it("pops its entry when the overlay closes some other way", async () => {
    const useCloseOnBack = await loadHook();
    const onClose = vi.fn();
    const update = await mount(useCloseOnBack, { active: true, onClose });
    expect(fakeHistory.position).toBe(1);

    await update({ active: false, onClose });
    await act(() => vi.runAllTimers());
    expect(fakeHistory.position).toBe(0);
    expect(fakeHistory.state).not.toHaveProperty("__havenOverlayEntry");
    expect(onClose).not.toHaveBeenCalled();
    expect(routerPopstates).toBe(0);
  });

  it("leaves a navigation alone when it lands on top of the entry, and steps past the leftover entry on Back", async () => {
    const useCloseOnBack = await loadHook();
    const update = await mount(useCloseOnBack, { active: true, onClose: vi.fn() });

    // The router navigates, then the overlay it was opened over closes.
    fakeHistory.pushState({ __TSR_index: 1, page: "B" });
    await update({ active: false, onClose: vi.fn() });
    await act(() => vi.runAllTimers());
    expect(fakeHistory.state).toMatchObject({ page: "B" });
    expect(fakeHistory.entries).toHaveLength(3);

    // Back from B lands on the leftover entry, which the router sees as page A, and skips it.
    await act(() => fakeHistory.back());
    expect(fakeHistory.state).toMatchObject({ page: "A" });
    expect(fakeHistory.state).not.toHaveProperty("__havenOverlayEntry");
    expect(fakeHistory.position).toBe(0);
    expect(routerPopstates).toBe(1);
  });

  it("does not touch history while inactive", async () => {
    const useCloseOnBack = await loadHook();
    const update = await mount(useCloseOnBack, { active: false, onClose: vi.fn() });
    await update({ active: false, onClose: vi.fn() });
    expect(fakeHistory.entries).toHaveLength(1);
  });

  it("does nothing in Electron", async () => {
    const useCloseOnBack = await loadHook({ desktopBridge: true });
    await mount(useCloseOnBack, { active: true, onClose: vi.fn() });
    expect(fakeHistory.entries).toHaveLength(1);
  });
});
