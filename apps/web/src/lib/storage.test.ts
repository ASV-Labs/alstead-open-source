import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createDeferredStorage, resolveLocalStorage, type StateStorage } from "./storage";

describe("resolveLocalStorage", () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
    vi.restoreAllMocks();
  });

  it("falls back to in-memory storage when accessing localStorage throws SecurityError", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });

    const storage = resolveLocalStorage();
    expect(storage.getItem("k")).toBeNull();
    storage.setItem("k", "value");
    expect(storage.getItem("k")).toBe("value");
    storage.removeItem("k");
    expect(storage.getItem("k")).toBeNull();
  });
});

describe("createDeferredStorage", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("catches QuotaExceededError during debounced writes and flush without throwing", () => {
    vi.useFakeTimers();
    const quotaError = new DOMException("Quota exceeded", "QuotaExceededError");
    const onError = vi.fn();
    const failingStorage: StateStorage = {
      getItem: () => null,
      setItem: () => {
        throw quotaError;
      },
      removeItem: () => {
        throw quotaError;
      },
    };

    const deferred = createDeferredStorage(
      failingStorage,
      (v: { text: string }) => JSON.stringify(v),
      300,
      {
        onError,
      },
    );

    deferred.setItem("drafts", { text: "hello world" });
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(quotaError);

    onError.mockClear();
    deferred.setItem("drafts", { text: "before unload" });
    expect(() => deferred.flush()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(quotaError);

    onError.mockClear();
    expect(() => deferred.removeItem("drafts")).not.toThrow();
    expect(onError).toHaveBeenCalledWith(quotaError);
  });

  it("warns and stays alive when no onError handler is provided", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deferred = createDeferredStorage(
      {
        getItem: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
        setItem: () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
        removeItem: () => {},
      },
      (v: string) => v,
      100,
    );

    expect(deferred.getItem("k")).toBeNull();
    deferred.setItem("k", "payload");
    expect(() => vi.advanceTimersByTime(150)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
