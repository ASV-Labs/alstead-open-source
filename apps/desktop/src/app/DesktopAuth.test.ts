// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - Hosted handoff test uses a real localhost listener without an OpenAI account.
import * as NodeHttp from "node:http";
import * as NodePath from "@effect/platform-node/NodePath";
import { codexAuthHandoffUrl, readCodexAuthDelivery } from "@alstead/shared/codexAuthHandoff";
import { EnvironmentId, ProviderInstanceId } from "@alstead/contracts";
import * as HostProcess from "@alstead/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { electronMock } = vi.hoisted(() => ({
  electronMock: {
    app: {
      setAsDefaultProtocolClient: vi.fn(),
      requestSingleInstanceLock: vi.fn(),
      releaseSingleInstanceLock: vi.fn(),
    },
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  },
}));

vi.mock("electron", () => electronMock);

import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAuth from "./DesktopAuth.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";

/** The service forwards web links; tests that are not about links ignore them. */
const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const layerDesktopAuth = (
  isDevelopment = true,
  events: string[] = [],
  platform: NodeJS.Platform = "darwin",
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop({
    exists: () => Effect.succeed(false),
  }),
  shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
  },
) => {
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir: "/tmp/t3-state",
    isDevelopment,
    appDataDirectory: "/tmp/app-data",
    platform,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopAuth.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodePath.layerPosix,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        fileSystemLayer,
      ),
    ),
  );
};

type BuildGlobals = typeof globalThis & {
  __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__?: string;
  __ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__?: string;
};

const configureAlsteadBuild = (configured: boolean) => {
  const build = globalThis as BuildGlobals;
  if (configured) {
    build.__ALSTEAD_BUILD_ALSTEAD_AUTH_URL__ = "https://alstead.example.test";
    build.__ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__ = "workshop-desktop";
  } else {
    delete build.__ALSTEAD_BUILD_ALSTEAD_AUTH_URL__;
    delete build.__ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__;
  }
};

beforeEach(() => {
  configureAlsteadBuild(false);
  electronMock.app.setAsDefaultProtocolClient.mockReset();
  electronMock.app.requestSingleInstanceLock.mockReset().mockReturnValue(true);
  electronMock.app.releaseSingleInstanceLock.mockReset();
  electronMock.ipcMain.handle.mockReset();
  electronMock.ipcMain.removeHandler.mockReset();
});

describe("DesktopAuth", () => {
  it.effect("acquires and releases the single-instance lock with the layer", () => {
    const events: string[] = [];
    electronMock.app.requestSingleInstanceLock.mockImplementation(() => {
      events.push("requestSingleInstanceLock");
      return true;
    });

    return Effect.gen(function* () {
      yield* Effect.scoped(Layer.build(layerDesktopAuth(true, events, "win32")));

      assert.deepEqual(electronMock.app.setAsDefaultProtocolClient.mock.calls, [["haven-dev"]]);
      assert.equal(electronMock.app.releaseSingleInstanceLock.mock.calls.length, 1);
      // The lock both lives in and creates the userData directory, so the real
      // path must be set before the lock is taken.
      assert.deepEqual(events, [
        "setPath:userData:/tmp/app-data/haven-dev",
        "requestSingleInstanceLock",
      ]);
    });
  });

  it.each([
    {
      name: "packaged Windows",
      isDevelopment: false,
      platform: "win32" as const,
      userData: "/tmp/app-data/haven",
    },
    {
      name: "development",
      isDevelopment: true,
      platform: "win32" as const,
      userData: "/tmp/app-data/haven-dev",
    },
  ])(
    "creates the bridge before startup can yield to the event loop ($name)",
    ({ isDevelopment, platform, userData }) => {
      const events: string[] = [];
      electronMock.app.requestSingleInstanceLock.mockImplementation(() => {
        events.push("requestSingleInstanceLock");
        return true;
      });
      // runSync throws if the layer ever suspends, which would let Electron emit
      // ready before the bridge exists. main.ts provides the same FileSystem.
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerDesktopAuth(isDevelopment, events, platform, DesktopPreReadyFileSystem.layer),
          ),
        ),
      );

      assert.deepEqual(events, [`setPath:userData:${userData}`, "requestSingleInstanceLock"]);
    },
  );

  it.effect("a build without Sign in with Alstead leaves macOS unlocked and adds no auth IPC", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(Layer.build(layerDesktopAuth(false, [], "darwin")));

      assert.deepEqual(electronMock.app.setAsDefaultProtocolClient.mock.calls, [["haven"]]);
      assert.equal(electronMock.app.requestSingleInstanceLock.mock.calls.length, 0);
      assert.equal(electronMock.app.releaseSingleInstanceLock.mock.calls.length, 0);
      assert.equal(electronMock.ipcMain.handle.mock.calls.length, 0);
    }),
  );

  it.effect("a build with Sign in with Alstead serves the auth bridge for the app window", () => {
    configureAlsteadBuild(true);
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layerDesktopAuth(false, [], "darwin"));
          // One session file per profile, so macOS takes the lock too.
          assert.equal(electronMock.app.requestSingleInstanceLock.mock.calls.length, 1);
          assert.deepEqual(
            electronMock.ipcMain.handle.mock.calls.map(([channel]) => channel),
            ["alstead-connect-auth"],
          );
          const handler = electronMock.ipcMain.handle.mock.calls[0]![1] as (
            event: unknown,
            action: unknown,
          ) => Promise<unknown>;
          const mainFrame = { url: "haven://app/settings" };
          const framed = {
            senderFrame: { url: "https://evil.example.test/" },
            sender: { mainFrame },
          };
          const error = yield* Effect.promise(() =>
            handler(framed, "token").then(
              () => null,
              (cause: unknown) => cause,
            ),
          );
          assert.instanceOf(error, Error);
          assert.equal((error as Error).message, "Untrusted auth caller");
        }),
      );

      assert.deepEqual(electronMock.ipcMain.removeHandler.mock.calls, [["alstead-connect-auth"]]);
      assert.equal(electronMock.app.releaseSingleInstanceLock.mock.calls.length, 1);
    });
  });

  it.effect("preserves bridge initialization failures", () => {
    const cause = new Error("bridge initialization failed");
    electronMock.app.requestSingleInstanceLock.mockImplementationOnce(() => {
      throw cause;
    });

    return Effect.gen(function* () {
      const error = yield* Effect.scoped(Layer.build(layerDesktopAuth(true, [], "win32"))).pipe(
        Effect.flip,
      );

      assert.instanceOf(error, DesktopAuth.DesktopAuthBridgeInitializationError);
      assert.equal(error.stateDir, "/tmp/t3-state");
      assert.equal(error.isDevelopment, true);
      assert.strictEqual(error.cause, cause);
      assert.equal(
        error.message,
        'Failed to initialize the desktop auth bridge for state directory "/tmp/t3-state" (development: true).',
      );
    });
  });

  it.effect("preserves bridge cleanup failures", () => {
    const cause = new Error("bridge cleanup failed");
    electronMock.app.releaseSingleInstanceLock.mockImplementation(() => {
      throw cause;
    });

    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.scoped(Layer.build(layerDesktopAuth(false, [], "win32"))),
      );

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, DesktopAuth.DesktopAuthBridgeCleanupError);
        assert.equal(error.stateDir, "/tmp/t3-state");
        assert.equal(error.isDevelopment, false);
        assert.strictEqual(error.cause, cause);
        assert.equal(
          error.message,
          'Failed to clean up the desktop auth bridge for state directory "/tmp/t3-state" (development: false).',
        );
      }
    });
  });

  it.effect("registers the second-instance handler in the primary instance", () => {
    const quit = vi.fn();
    const registeredEvents: string[] = [];
    const electronApp = {
      quit: Effect.sync(quit),
      on: (eventName: string) =>
        Effect.sync(() => {
          registeredEvents.push(eventName);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {} as ElectronWindow.ElectronWindow["Service"];

    return Effect.gen(function* () {
      const auth = yield* DesktopAuth.DesktopAuth;
      const exit = yield* Effect.exit(Effect.scoped(auth.configure));

      assert.isTrue(Exit.isSuccess(exit));
      assert.equal(quit.mock.calls.length, 0);
      assert.deepEqual(registeredEvents, ["open-url", "open-file", "second-instance"]);
    }).pipe(
      Effect.provide(layerDesktopAuth()),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });

  it.effect("quits and interrupts startup in a secondary instance", () => {
    electronMock.app.requestSingleInstanceLock.mockReturnValue(false);
    const quit = vi.fn();
    const registeredEvents: string[] = [];
    const electronApp = {
      quit: Effect.sync(quit),
      on: (eventName: string) =>
        Effect.sync(() => {
          registeredEvents.push(eventName);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {} as ElectronWindow.ElectronWindow["Service"];

    return Effect.gen(function* () {
      const auth = yield* DesktopAuth.DesktopAuth;
      const exit = yield* Effect.exit(Effect.scoped(auth.configure));

      assert.isTrue(Exit.hasInterrupts(exit));
      assert.equal(quit.mock.calls.length, 1);
      assert.deepEqual(registeredEvents, []);
    }).pipe(
      Effect.provide(layerDesktopAuth(true, [], "win32")),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });
});

it.effect(
  "provider auth deep links navigate and reveal the running desktop and leave other app URLs alone",
  () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const revealed = Promise.withResolvers<void>();
    const loadURL = vi.fn(async (_url: string) => undefined);
    const window = { loadURL };
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeed(Option.some(window)),
      reveal: () => Effect.sync(() => revealed.resolve()),
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    return Effect.gen(function* () {
      const auth = yield* DesktopAuth.DesktopAuth;
      yield* auth.configure;
      const event = { preventDefault: vi.fn() };
      listeners.get("open-url")!(event, "haven-dev://app/auth/callback?code=other-code");
      listeners.get("open-url")!(event, "haven://app/welcome");
      assert.equal(loadURL.mock.calls.length, 0);
      assert.equal(event.preventDefault.mock.calls.length, 0);
      listeners.get("second-instance")!({}, [
        "t3",
        "haven-dev://app/settings/providers?instanceId=work&code=never-forward",
      ]);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(loadURL.mock.calls, [
        ["haven-dev://app/settings/providers?instanceId=work"],
      ]);
      listeners.get("open-url")!(event, "haven-dev://app/welcome#agents:machine-id");
      assert.equal(event.preventDefault.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopAuth()),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  },
);

it.effect.each(["startup", "open-url"] as const)(
  "receives hosted web sign-in through the desktop %s handler",
  (entry) =>
    Effect.gen(function* () {
      const port = yield* Effect.promise(async () => {
        const server = NodeHttp.createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("address");
        await new Promise<void>((resolve) => server.close(() => resolve()));
        return address.port;
      });
      const authorize = new URL("https://auth.openai.com/api/accounts/authorize");
      authorize.search = new URLSearchParams({
        client_id: "dynamic_agent_client",
        response_type: "code",
        redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
        state: "a".repeat(43),
        code_challenge_method: "S256",
        code_challenge: "b".repeat(43),
      }).toString();
      const request = {
        authorizationUrl: authorize.toString(),
        returnUrl: "http://localhost:5733/welcome#agents:remote-one",
        environmentId: EnvironmentId.make("remote-one"),
        instanceId: ProviderInstanceId.make("work"),
        flowId: "flow-one",
      };
      const link = codexAuthHandoffUrl(request, true);
      const delivered = Promise.withResolvers<string>();
      const shell = ElectronShell.ElectronShell.of({
        openExternal: (value) =>
          Effect.promise(async () => {
            const url = new URL(String(value));
            const callback = new URL(url.searchParams.get("redirect_uri")!);
            callback.search = new URLSearchParams({
              state: url.searchParams.get("state")!,
              code: "test-code",
              client_id: "oaiapp_test",
            }).toString();
            const response = await fetch(callback, { redirect: "manual" });
            delivered.resolve(response.headers.get("location")!);
            return true;
          }),
        openSystemSettings: () => Effect.succeed(false),
        copyText: () => Effect.void,
      });
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const electronApp = {
        whenReady: Effect.void,
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      yield* Effect.gen(function* () {
        const auth = yield* DesktopAuth.DesktopAuth;
        yield* auth.configure;
        if (entry === "open-url") {
          const event = { preventDefault: vi.fn() };
          listeners.get("open-url")!(event, link);
          assert.strictEqual(event.preventDefault.mock.calls.length, 1);
        }
        const delivery = readCodexAuthDelivery(yield* Effect.promise(() => delivered.promise));
        assert.strictEqual(delivery?.environmentId, request.environmentId);
        assert.strictEqual(delivery?.instanceId, request.instanceId);
        assert.strictEqual(delivery?.flowId, request.flowId);
        assert.strictEqual(delivery?.returnUrl, request.returnUrl);
      }).pipe(
        Effect.provide(layerDesktopAuth(true, [], "darwin", undefined, shell)),
        Effect.provideService(HostProcess.Arguments, entry === "startup" ? ["t3", link] : ["t3"]),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          {} as ElectronWindow.ElectronWindow["Service"],
        ),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
      );
    }).pipe(Effect.scoped),
);

it.effect("hands web and app links to the renderer and leaves other links alone", () =>
  Effect.gen(function* () {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const electronApp = {
      whenReady: Effect.void,
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const received: Array<string> = [];
    yield* Effect.gen(function* () {
      const auth = yield* DesktopAuth.DesktopAuth;
      yield* auth.configure;
      const open = (url: string) => {
        const event = { preventDefault: vi.fn() };
        listeners.get("open-url")!(event, url);
        return event.preventDefault.mock.calls.length;
      };
      // macOS hands the default browser every web link.
      assert.strictEqual(open("https://example.com/page"), 1);
      assert.strictEqual(open("http://localhost:3000/"), 1);
      // Prompt and thread links ride the same queue; the renderer routes them in the app.
      assert.strictEqual(open("haven://new?prompt=hi"), 1);
      assert.strictEqual(open("haven://threads/env-1/thread-1"), 1);
      // Anything else is not a web page; Electron keeps its own handling.
      assert.strictEqual(open("mailto:hello@example.com"), 0);
      assert.strictEqual(open("haven://somewhere-else"), 0);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(received, [
        "https://example.com/page",
        "http://localhost:3000/",
        "haven://new?prompt=hi",
        "haven://threads/env-1/thread-1",
      ]);
    }).pipe(
      Effect.provide(layerDesktopAuth(true, [], "darwin")),
      Effect.provideService(HostProcess.Arguments, ["t3"]),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) => Effect.sync(() => void received.push(url)),
          setRendererReady: () => Effect.void,
        }),
      ),
    );
  }).pipe(Effect.scoped),
);
