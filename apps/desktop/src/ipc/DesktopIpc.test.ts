import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "./DesktopIpc.ts";

const invokeMethod: DesktopIpc.DesktopIpcMethod<never, never> = {
  channel: "desktop.test.invoke",
  handler: () => Effect.void,
};

const syncMethod: DesktopIpc.DesktopSyncIpcMethod<never, never> = {
  channel: "desktop.test.sync",
  handler: () => Effect.void,
};

function makeIpcMain(
  overrides: Partial<DesktopIpc.DesktopIpcMain> = {},
): DesktopIpc.DesktopIpcMain {
  return {
    removeHandler: vi.fn(),
    handle: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    ...overrides,
  };
}

function makeTrustedEvent(url = "haven://app/"): DesktopIpc.DesktopIpcInvokeEvent {
  const mainFrame = { url };
  return {
    sender: { id: 7, mainFrame },
    senderFrame: mainFrame,
  };
}

describe("DesktopIpc", () => {
  it.effect("preserves invoke registration context and cause", () =>
    Effect.gen(function* () {
      const cause = new Error("invoke registration failed");
      const ipcMain = makeIpcMain({
        handle: () => {
          throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const error = yield* Effect.flip(Effect.scoped(ipc.handle(invokeMethod)));

      assert.instanceOf(error, DesktopIpc.DesktopIpcRegistrationError);
      assert.strictEqual(error.handlerKind, "invoke");
      assert.strictEqual(error.channel, invokeMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.include(error.message, "invoke");
      assert.include(error.message, invokeMethod.channel);
      assert.notInclude(error.message, cause.message);
    }),
  );

  it.effect("forwards the invoke sender to the method for trusted app origins", () =>
    Effect.gen(function* () {
      let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_channel, registered) => {
            listener = registered;
          },
        }),
        { isDevelopment: false },
      );
      const trustedEvent = makeTrustedEvent("haven://app/threads/1");
      let received: DesktopIpc.DesktopIpcInvokeEvent | undefined;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle({
            channel: "desktop.test.sender",
            handler: (_raw, event) =>
              Effect.sync(() => {
                received = event;
              }),
          });
          yield* Effect.promise(async () => listener!(trustedEvent, undefined));
        }),
      );

      assert.strictEqual(received, trustedEvent);
    }),
  );

  it.effect("rejects invoke calls from foreign senderFrame, subframes, or untrusted origins", () =>
    Effect.gen(function* () {
      let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
      let invoked = 0;
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_channel, registered) => {
            listener = registered;
          },
        }),
        { isDevelopment: false },
      );

      const mainFrame = { url: "haven://app/" };
      const untrustedEvents: ReadonlyArray<DesktopIpc.DesktopIpcInvokeEvent> = [
        // Subframe / different frame object even with same URL
        { sender: { id: 1, mainFrame }, senderFrame: { url: "haven://app/" } },
        // Foreign HTTPS origin
        (() => {
          const evil = { url: "https://evil.example.test/" };
          return { sender: { id: 2, mainFrame: evil }, senderFrame: evil };
        })(),
        // Localhost rejected in production mode
        (() => {
          const dev = { url: "http://localhost:5173/" };
          return { sender: { id: 3, mainFrame: dev }, senderFrame: dev };
        })(),
        // Wrong host under haven://
        (() => {
          const wrongHost = { url: "haven://evil/" };
          return { sender: { id: 4, mainFrame: wrongHost }, senderFrame: wrongHost };
        })(),
        // Missing senderFrame
        { sender: { id: 5, mainFrame }, senderFrame: null },
      ];

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle({
            channel: "desktop.test.guarded",
            handler: () =>
              Effect.sync(() => {
                invoked += 1;
              }),
          });
          for (const badEvent of untrustedEvents) {
            const rejected = yield* Effect.promise(async () => {
              try {
                await listener!(badEvent, undefined);
                return null;
              } catch (error) {
                return error;
              }
            });
            assert.instanceOf(rejected, DesktopIpc.DesktopIpcUntrustedSenderError);
          }
        }),
      );

      assert.strictEqual(invoked, 0);
    }),
  );

  it.effect("allows dev origins in development mode and rejects foreign sync IPC senders", () =>
    Effect.gen(function* () {
      let invokeListener: DesktopIpc.DesktopIpcHandleListener | undefined;
      let syncListener: DesktopIpc.DesktopIpcSyncListener | undefined;
      const ipc = DesktopIpc.make(
        makeIpcMain({
          handle: (_channel, registered) => {
            invokeListener = registered;
          },
          on: (_channel, registered) => {
            syncListener = registered;
          },
        }),
        { isDevelopment: true },
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ipc.handle({
            channel: "desktop.test.dev",
            handler: () => Effect.succeed("ok"),
          });
          yield* ipc.handleSync({
            channel: "desktop.test.sync.guarded",
            handler: () => Effect.succeed("sync-ok"),
          });

          for (const url of [
            "haven://app/",
            "alstead://app/workspace",
            "haven-dev://app/",
            "http://localhost:5173/",
            "http://127.0.0.1:5173/",
          ]) {
            const res = yield* Effect.promise(async () =>
              invokeListener!(makeTrustedEvent(url), undefined),
            );
            assert.strictEqual(res, "ok");
          }

          const trustedSyncFrame = { url: "http://127.0.0.1:5173/" };
          const trustedSyncEvent: DesktopIpc.DesktopIpcSyncEvent = {
            sender: { id: 1, mainFrame: trustedSyncFrame },
            senderFrame: trustedSyncFrame,
            returnValue: undefined,
          };
          syncListener!(trustedSyncEvent);
          assert.strictEqual(trustedSyncEvent.returnValue, "sync-ok");

          const evilFrame = { url: "https://evil.example.test/" };
          const evilSyncEvent: DesktopIpc.DesktopIpcSyncEvent = {
            sender: { id: 2, mainFrame: evilFrame },
            senderFrame: evilFrame,
            returnValue: "should-clear",
          };
          assert.throws(() => syncListener!(evilSyncEvent));
          assert.isUndefined(evilSyncEvent.returnValue);
        }),
      );
    }),
  );

  it.effect("preserves sync unregistration context and cause in the finalizer defect", () =>
    Effect.gen(function* () {
      const cause = new Error("sync unregistration failed");
      let removeCount = 0;
      const ipcMain = makeIpcMain({
        removeAllListeners: () => {
          removeCount += 1;
          if (removeCount === 2) throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const exit = yield* Effect.exit(Effect.scoped(ipc.handleSync(syncMethod)));

      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Success") return;
      const error = Cause.squash(exit.cause);
      assert.instanceOf(error, DesktopIpc.DesktopIpcUnregistrationError);
      assert.strictEqual(error.handlerKind, "sync");
      assert.strictEqual(error.channel, syncMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }),
  );
});
