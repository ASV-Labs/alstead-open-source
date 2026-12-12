import { describe, expect, it, vi } from "vite-plus/test";

import {
  type CapturedPreviewErrorPayload,
  MAX_CAPTURED_MESSAGE_CHARS,
  MAX_CAPTURED_STACK_CHARS,
  MAX_CAPTURED_URL_CHARS,
  type PreviewErrorWindowTarget,
  extractRuntimeErrorPayload,
  extractUnhandledRejectionPayload,
  installPreviewErrorCapture,
} from "./PreviewErrorCapture.ts";
import { PREVIEW_ERROR_CHANNEL } from "./GuestProtocol.ts";
import { PREVIEW_WEBVIEW_PREFERENCES } from "./WebviewPreferences.ts";

function createFakeWindow() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const target: PreviewErrorWindowTarget = {
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    target,
    dispatch(type: "error" | "unhandledrejection", event: unknown) {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    listenerCount(type: "error" | "unhandledrejection") {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe("PreviewErrorCapture", () => {
  it("extracts structured runtime error payloads with bounded primitive fields", () => {
    const err = new TypeError("Cannot read properties of undefined (reading 'map')");
    const payload = extractRuntimeErrorPayload(
      {
        message: "Uncaught TypeError: Cannot read properties of undefined (reading 'map')",
        filename: "http://localhost:5173/src/App.tsx",
        lineno: 42,
        colno: 17,
        error: err,
      },
      1_700_000_000_000,
    );

    expect(payload).toMatchObject({
      kind: "runtime",
      message: "Uncaught TypeError: Cannot read properties of undefined (reading 'map')",
      sourceUrl: "http://localhost:5173/src/App.tsx",
      line: 42,
      column: 17,
      timestamp: 1_700_000_000_000,
    });
    expect(typeof payload?.stack).toBe("string");
  });

  it("extracts unhandled promise rejections from Error, string, and empty reasons", () => {
    const fromError = extractUnhandledRejectionPayload(
      { reason: new Error("Failed to fetch /api/items") },
      100,
    );
    expect(fromError?.kind).toBe("unhandled-rejection");
    expect(fromError?.message).toBe("Error: Failed to fetch /api/items");
    expect(typeof fromError?.stack).toBe("string");

    const fromString = extractUnhandledRejectionPayload({ reason: "Network timeout" }, 200);
    expect(fromString).toEqual({
      kind: "unhandled-rejection",
      message: "Network timeout",
      timestamp: 200,
    });

    const fromEmpty = extractUnhandledRejectionPayload({ reason: undefined }, 300);
    expect(fromEmpty).toEqual({
      kind: "unhandled-rejection",
      message: "Unhandled promise rejection",
      timestamp: 300,
    });
  });

  it("safely neutralizes hostile guest objects with throwing getters", () => {
    const hostileError = {};
    Object.defineProperty(hostileError, "message", {
      get() {
        throw new Error("getter trap");
      },
    });
    Object.defineProperty(hostileError, "stack", {
      get() {
        throw new Error("stack trap");
      },
    });
    Object.defineProperty(hostileError, "toString", {
      get() {
        throw new Error("toString trap");
      },
    });

    expect(() =>
      extractRuntimeErrorPayload({ error: hostileError, message: "Safe fallback" }, 10),
    ).not.toThrow();
    expect(
      extractRuntimeErrorPayload({ error: hostileError, message: "Safe fallback" }, 10),
    ).toEqual({
      kind: "runtime",
      message: "Safe fallback",
      timestamp: 10,
    });

    expect(() => extractUnhandledRejectionPayload({ reason: hostileError }, 20)).not.toThrow();
    expect(extractUnhandledRejectionPayload({ reason: hostileError }, 20)).toEqual({
      kind: "unhandled-rejection",
      message: "Unhandled promise rejection",
      timestamp: 20,
    });
  });

  it("bounds oversized messages, stacks, and URLs", () => {
    const payload = extractRuntimeErrorPayload(
      {
        message: "x".repeat(MAX_CAPTURED_MESSAGE_CHARS + 500),
        filename: `http://localhost:5173/${"a".repeat(MAX_CAPTURED_URL_CHARS + 200)}`,
        error: { stack: "s".repeat(MAX_CAPTURED_STACK_CHARS + 500) },
      },
      10,
    );

    expect(payload?.message.length).toBe(MAX_CAPTURED_MESSAGE_CHARS);
    expect(payload?.sourceUrl?.length).toBe(MAX_CAPTURED_URL_CHARS);
    expect(payload?.stack?.length).toBe(MAX_CAPTURED_STACK_CHARS);
  });

  it("rate-limits burst error floods and cleans up listeners on dispose", () => {
    const fakeWindow = createFakeWindow();
    const received: CapturedPreviewErrorPayload[] = [];
    let currentTime = 1_000;

    const dispose = installPreviewErrorCapture(
      fakeWindow.target,
      (payload) => received.push(payload),
      {
        maxEventsPerWindow: 2,
        windowMs: 1_000,
        now: () => currentTime,
      },
    );

    expect(fakeWindow.listenerCount("error")).toBe(1);
    expect(fakeWindow.listenerCount("unhandledrejection")).toBe(1);

    fakeWindow.dispatch("error", { message: "err-1" });
    fakeWindow.dispatch("unhandledrejection", { reason: "rej-2" });
    fakeWindow.dispatch("error", { message: "err-3-dropped" });
    expect(received.map((item) => item.message)).toEqual(["err-1", "rej-2"]);

    // After sliding window expires, capture resumes.
    currentTime = 2_500;
    fakeWindow.dispatch("error", { message: "err-4-allowed" });
    expect(received.map((item) => item.message)).toEqual(["err-1", "rej-2", "err-4-allowed"]);

    dispose();
    expect(fakeWindow.listenerCount("error")).toBe(0);
    expect(fakeWindow.listenerCount("unhandledrejection")).toBe(0);
  });

  it("never lets callback failures propagate back into the guest page", () => {
    const fakeWindow = createFakeWindow();
    const onError = vi.fn(() => {
      throw new Error("ipc unavailable");
    });

    const dispose = installPreviewErrorCapture(fakeWindow.target, onError);
    expect(() => fakeWindow.dispatch("error", { message: "boom" })).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("uses a dedicated guest IPC channel while preserving contextIsolation=true", () => {
    expect(PREVIEW_ERROR_CHANNEL).toBe("preview:error-captured");
    expect(PREVIEW_WEBVIEW_PREFERENCES).toContain("contextIsolation=true");
  });
});
