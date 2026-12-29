// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const reactDomMocks = vi.hoisted(() => ({
  flushSync: vi.fn((callback: () => void) => callback()),
}));

vi.mock("react-dom", () => ({
  flushSync: reactDomMocks.flushSync,
}));

import { observeResize } from "./observeResize";

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly observed = new Set<Element>();

  constructor(readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }

  observe(element: Element) {
    this.observed.add(element);
  }

  unobserve(element: Element) {
    this.observed.delete(element);
  }

  disconnect() {
    this.observed.clear();
  }

  emit(entries: Array<{ target: Element; width: number; height: number }>) {
    this.callback(
      entries.map(
        ({ target, width, height }) =>
          ({
            target,
            contentRect: { width, height },
          }) as ResizeObserverEntry,
      ),
      this as unknown as ResizeObserver,
    );
  }
}

describe("observeResize", () => {
  let frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  let cancelFrame: ReturnType<typeof vi.fn>;

  function flushFrames() {
    const queued = [...frames.values()];
    frames.clear();
    for (const callback of queued) callback(0);
  }

  beforeEach(() => {
    MockResizeObserver.instances = [];
    frames = new Map();
    nextFrameId = 1;
    cancelFrame = vi.fn((id: number) => {
      frames.delete(id);
    });
    reactDomMocks.flushSync.mockClear();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("delivers batched resize entries on the next animation frame without calling flushSync", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    const callback = vi.fn();

    const stop = observeResize([first, second], callback);
    const instance = MockResizeObserver.instances[0]!;
    instance.emit([
      { target: first, width: 320, height: 200 },
      { target: second, width: 640, height: 480 },
    ]);

    expect(reactDomMocks.flushSync).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    flushFrames();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[0]).toHaveLength(2);

    stop();
  });

  it("coalesces repeated resizes per target and cancels pending frames on disconnect", () => {
    const element = document.createElement("div");
    const callback = vi.fn();

    const stop = observeResize(element, callback);
    const instance = MockResizeObserver.instances[0]!;
    instance.emit([{ target: element, width: 100, height: 100 }]);
    instance.emit([{ target: element, width: 200, height: 150 }]);
    expect(frames.size).toBe(1);
    flushFrames();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[0]?.[0]?.contentRect).toEqual({ width: 200, height: 150 });

    instance.emit([{ target: element, width: 300, height: 200 }]);
    expect(frames.size).toBe(1);
    stop();
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    flushFrames();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("delivers unchanged initial entries only to late subscribers", () => {
    const element = document.createElement("div");
    const existing = vi.fn();
    const late = vi.fn();

    const stopExisting = observeResize(element, existing);
    const instance = MockResizeObserver.instances[0]!;
    instance.emit([{ target: element, width: 400, height: 300 }]);
    flushFrames();
    expect(existing).toHaveBeenCalledTimes(1);

    const stopLate = observeResize(element, late);
    instance.emit([{ target: element, width: 400, height: 300 }]);
    flushFrames();
    expect(existing).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(1);

    stopExisting();
    stopLate();
    expect(instance.observed.size).toBe(0);
  });

  it("isolates errors thrown by one subscriber from others", () => {
    const element = document.createElement("div");
    const healthy = vi.fn();
    const throwing = vi.fn(() => {
      throw new Error("boom");
    });
    const microtasks: Array<() => void> = [];
    vi.stubGlobal("queueMicrotask", (fn: () => void) => {
      microtasks.push(fn);
    });

    const stopA = observeResize(element, throwing);
    const stopB = observeResize(element, healthy);
    const instance = MockResizeObserver.instances[0]!;
    instance.emit([{ target: element, width: 100, height: 100 }]);
    flushFrames();

    expect(throwing).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(microtasks).toHaveLength(1);
    expect(() => microtasks[0]!()).toThrow("boom");

    stopA();
    stopB();
  });
});
