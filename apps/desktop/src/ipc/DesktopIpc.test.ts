import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "./DesktopIpc.ts";
import { installCliCommand } from "./methods/cliCommand.ts";
import { hideHerd, openHerdThread } from "./methods/herdPanel.ts";
import { importBrowserCookies } from "./methods/preview.ts";
import { setServerExposureMode } from "./methods/serverExposure.ts";
import { ensureSshEnvironment } from "./methods/sshEnvironment.ts";
import { getLocalEnvironmentBearerToken, getLocalEnvironmentBootstraps } from "./methods/window.ts";
import { setWslDistro } from "./methods/wsl.ts";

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

  it.effect(
    "pins dev origins strictly to devServerUrl and rejects other loopback ports and foreign sync IPC senders",
    () =>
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
          { isDevelopment: true, devServerUrl: "http://127.0.0.1:5173" },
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
              "alstead-dev://app/",
              "http://127.0.0.1:5173/",
              "http://127.0.0.1:5173/threads/123",
            ]) {
              const res = yield* Effect.promise(async () =>
                invokeListener!(makeTrustedEvent(url), undefined),
              );
              assert.strictEqual(res, "ok");
            }

            // Different ports or different loopback hostnames must be rejected even in dev mode.
            for (const disallowedDevUrl of [
              "http://127.0.0.1:5174/",
              "http://127.0.0.1:8080/",
              "http://localhost:5173/",
              "http://localhost:9999/",
              "https://127.0.0.1:5173/",
            ]) {
              const rejected = yield* Effect.promise(async () => {
                try {
                  await invokeListener!(makeTrustedEvent(disallowedDevUrl), undefined);
                  return null;
                } catch (error) {
                  return error;
                }
              });
              assert.instanceOf(rejected, DesktopIpc.DesktopIpcUntrustedSenderError);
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

  it.effect(
    "rejects arbitrary localhost origins in dev mode when devServerUrl is unset or non-loopback",
    () =>
      Effect.gen(function* () {
        assert.isFalse(
          DesktopIpc.isTrustedDesktopIpcOrigin("http://localhost:5173/", {
            isDevelopment: true,
            devServerUrl: null,
          }),
        );
        assert.isFalse(
          DesktopIpc.isTrustedDesktopIpcOrigin("https://evil.example.test/", {
            isDevelopment: true,
            devServerUrl: "https://evil.example.test",
          }),
        );
        assert.isTrue(
          DesktopIpc.isTrustedDesktopIpcOrigin("http://localhost:5173/app", {
            isDevelopment: true,
            devServerUrl: "http://localhost:5173",
          }),
        );
      }),
  );

  it.effect("enforces main-window webContents.id verification for privileged IPC methods", () =>
    Effect.gen(function* () {
      DesktopIpc.clearTrustedMainWebContentsIds();
      const unregister = DesktopIpc.registerTrustedMainWebContentsId(42);
      try {
        let listener: DesktopIpc.DesktopIpcHandleListener | undefined;
        const ipc = DesktopIpc.make(
          makeIpcMain({
            handle: (_channel, registered) => {
              listener = registered;
            },
          }),
          { isDevelopment: false },
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ipc.handle({
              channel: "desktop.test.privileged",
              requireMainWindow: true,
              handler: () => Effect.succeed("secret-ok"),
            });

            const mainFrame = { url: "haven://app/" };
            const mainEvent: DesktopIpc.DesktopIpcInvokeEvent = {
              sender: { id: 42, mainFrame },
              senderFrame: mainFrame,
            };
            const ok = yield* Effect.promise(async () => listener!(mainEvent, undefined));
            assert.strictEqual(ok, "secret-ok");

            const foreignWebContentsEvent: DesktopIpc.DesktopIpcInvokeEvent = {
              sender: { id: 99, mainFrame },
              senderFrame: mainFrame,
            };
            const rejected = yield* Effect.promise(async () => {
              try {
                await listener!(foreignWebContentsEvent, undefined);
                return null;
              } catch (error) {
                return error;
              }
            });
            assert.instanceOf(rejected, DesktopIpc.DesktopIpcUntrustedSenderError);
          }),
        );
      } finally {
        unregister();
        DesktopIpc.clearTrustedMainWebContentsIds();
      }
    }),
  );

  it.effect(
    "enforces requireMainWindow: true across all real privileged desktop IPC handlers (BLOCKER-2)",
    () =>
      Effect.gen(function* () {
        DesktopIpc.clearTrustedMainWebContentsIds();
        const unregister = DesktopIpc.registerTrustedMainWebContentsId(77);
        try {
          const invokeListeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
          const syncListeners = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
          const ipc = DesktopIpc.make(
            makeIpcMain({
              handle: (channel, listener) => {
                invokeListeners.set(channel, listener);
              },
              on: (channel, listener) => {
                syncListeners.set(channel, listener);
              },
            }),
            { isDevelopment: false, requireMainWindow: true },
          );

          const privilegedInvokeMethods = [
            getLocalEnvironmentBearerToken,
            importBrowserCookies,
            ensureSshEnvironment,
            setServerExposureMode,
            installCliCommand,
            setWslDistro,
          ];

          for (const method of privilegedInvokeMethods) {
            assert.strictEqual(
              method.requireMainWindow,
              true,
              `expected ${method.channel} to declare requireMainWindow: true`,
            );
          }
          assert.strictEqual(getLocalEnvironmentBootstraps.requireMainWindow, true);
          assert.strictEqual(openHerdThread.requireMainWindow, false);
          assert.strictEqual(hideHerd.requireMainWindow, false);

          yield* Effect.scoped(
            Effect.gen(function* () {
              // Register with stubbed Effect.void handlers carrying each real method's channel & requireMainWindow flag.
              for (const method of privilegedInvokeMethods) {
                yield* ipc.handle({
                  channel: method.channel,
                  ...(method.requireMainWindow !== undefined
                    ? { requireMainWindow: method.requireMainWindow }
                    : {}),
                  handler: () => Effect.succeed("ok"),
                });
              }
              yield* ipc.handleSync({
                channel: getLocalEnvironmentBootstraps.channel,
                ...(getLocalEnvironmentBootstraps.requireMainWindow !== undefined
                  ? { requireMainWindow: getLocalEnvironmentBootstraps.requireMainWindow }
                  : {}),
                handler: () => Effect.succeed([]),
              });
              yield* ipc.handle({
                channel: hideHerd.channel,
                ...(hideHerd.requireMainWindow !== undefined
                  ? { requireMainWindow: hideHerd.requireMainWindow }
                  : {}),
                handler: () => Effect.succeed("hidden"),
              });

              const mainFrame = { url: "haven://app/" };
              const secondaryEvent: DesktopIpc.DesktopIpcInvokeEvent = {
                sender: { id: 999, mainFrame },
                senderFrame: mainFrame,
              };
              const mainEvent: DesktopIpc.DesktopIpcInvokeEvent = {
                sender: { id: 77, mainFrame },
                senderFrame: mainFrame,
              };

              // EVERY privileged invoke method MUST reject non-main webContents.id (even on haven://app).
              for (const method of privilegedInvokeMethods) {
                const listener = invokeListeners.get(method.channel)!;
                const rejected = yield* Effect.promise(async () => {
                  try {
                    await listener(secondaryEvent, undefined);
                    return null;
                  } catch (error) {
                    return error;
                  }
                });
                assert.instanceOf(
                  rejected,
                  DesktopIpc.DesktopIpcUntrustedSenderError,
                  `expected ${method.channel} to reject non-main webContents`,
                );
                const accepted = yield* Effect.promise(async () => listener(mainEvent, undefined));
                assert.strictEqual(accepted, "ok");
              }

              // Privileged sync method getLocalEnvironmentBootstraps MUST reject non-main webContents.id.
              const syncListener = syncListeners.get(getLocalEnvironmentBootstraps.channel)!;
              const secondarySyncEvent: DesktopIpc.DesktopIpcSyncEvent = {
                sender: { id: 999, mainFrame },
                senderFrame: mainFrame,
                returnValue: undefined,
              };
              let syncThrew: unknown = null;
              try {
                syncListener(secondarySyncEvent);
              } catch (error) {
                syncThrew = error;
              }
              assert.instanceOf(syncThrew, DesktopIpc.DesktopIpcUntrustedSenderError);

              // Explicit secondary-window channel (hideHerd) still works from a secondary haven://app window.
              const hideResult = yield* Effect.promise(async () =>
                invokeListeners.get(hideHerd.channel)!(secondaryEvent, undefined),
              );
              assert.strictEqual(hideResult, "hidden");
            }),
          );
        } finally {
          unregister();
          DesktopIpc.clearTrustedMainWebContentsIds();
        }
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
