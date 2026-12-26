import * as Electron from "electron";
import { createAlsteadDesktopAuth, desktopAlsteadConfig } from "./AlsteadDesktopAuth.ts";
import * as NodeURL from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { codexAuthDeliveryUrl, readCodexAuthHandoff } from "@alstead/shared/codexAuthHandoff";
import { receiveCodexAuthCallback, CodexAuthCallbackError } from "./CodexAuthCallback.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import { providerAuthReturnUrl } from "@alstead/shared/providerAuthReturnUrl";
import { promptLinkAppPath } from "@alstead/shared/promptLinks";
import * as HostProcess from "@alstead/shared/HostProcess";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

declare const __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__: string | undefined;
declare const __ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__: string | undefined;

export class DesktopAuthBridgeInitializationError extends Schema.TaggedError<DesktopAuthBridgeInitializationError>()(
  "DesktopAuthBridgeInitializationError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to initialize the desktop auth bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

export class DesktopAuthBridgeCleanupError extends Schema.TaggedError<DesktopAuthBridgeCleanupError>()(
  "DesktopAuthBridgeCleanupError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to clean up the desktop auth bridge for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

/**
 * Owns how the desktop app is reached from outside: the single-instance lock,
 * Sign in with Alstead (when the build is configured for it), provider sign-in
 * handoffs, and app and web links delivered by the OS.
 */
export class DesktopAuth extends Context.Service<
  DesktopAuth,
  {
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | ElectronWindow.ElectronWindow
      | DesktopWebLinks.DesktopWebLinks
      | Scope.Scope
    >;
  }
>()("@alstead/desktop/app/DesktopAuth") {}

const ALSTEAD_AUTH_CHANNEL = "alstead-connect-auth";

function createDesktopAuthBridge(input: {
  readonly stateDir: string;
  readonly isDevelopment: boolean;
  readonly platform: NodeJS.Platform;
}) {
  const scheme = ElectronProtocol.getDesktopScheme(input.isDevelopment);
  const config = desktopAlsteadConfig(
    typeof __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__ === "undefined"
      ? ""
      : __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__,
    typeof __ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__ === "undefined"
      ? ""
      : __ALSTEAD_BUILD_ALSTEAD_DESKTOP_CLIENT_ID__,
  );
  // Routes haven:// links (provider sign-in returns, prompt and thread links) to
  // this app where the OS asks at runtime: Windows and unpackaged builds.
  // Packaged macOS and Linux builds also declare the scheme in their bundle.
  Electron.app.setAsDefaultProtocolClient(scheme);
  // A second launch hands its links to the first through `second-instance`.
  // macOS sends links to the running app itself, so there the lock only guards
  // the one encrypted Alstead session file each profile keeps.
  const usesSingleInstanceLock = config !== null || input.platform !== "darwin";
  const isPrimaryInstance = usesSingleInstanceLock
    ? Electron.app.requestSingleInstanceLock()
    : true;
  if (!isPrimaryInstance) return { isPrimaryInstance, cleanup: () => {} };
  const releaseLock = () => {
    if (usesSingleInstanceLock) Electron.app.releaseSingleInstanceLock();
  };
  if (!config) return { isPrimaryInstance, cleanup: releaseLock };

  const auth = createAlsteadDesktopAuth(config, {
    stateDir: input.stateDir,
    openExternal: (url) => Electron.shell.openExternal(url),
    encrypt: (value) => {
      if (
        !Electron.safeStorage.isEncryptionAvailable() ||
        Electron.safeStorage.getSelectedStorageBackend?.() === "basic_text"
      )
        throw Error(
          "A secure operating-system credential store is required to sign in with Alstead.",
        );
      return Electron.safeStorage.encryptString(value);
    },
    decrypt: (value) => Electron.safeStorage.decryptString(value),
  });
  Electron.ipcMain.handle(ALSTEAD_AUTH_CHANNEL, async (event, action: unknown) => {
    const frame = event.senderFrame;
    const expected = `${scheme}://app`;
    if (!frame || frame !== event.sender.mainFrame || !frame.url.startsWith(`${expected}/`))
      throw Error("Untrusted auth caller");
    if (action === "token") return auth.getToken();
    if (action === "signin") return auth.signIn();
    if (action === "signout") return auth.signOut();
    if (action === "cancel") return auth.cancel();
    throw Error("Invalid auth action");
  });
  return {
    isPrimaryInstance,
    cleanup: () => {
      auth.cancel();
      Electron.ipcMain.removeHandler(ALSTEAD_AUTH_CHANNEL);
      releaseLock();
    },
  };
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;

  // The single-instance lock lives in (and creates) the userData directory, so
  // the real path must be set before the bridge takes it.
  const userDataPath = yield* DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  const bridge = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        createDesktopAuthBridge({
          stateDir: environment.stateDir,
          isDevelopment: environment.isDevelopment,
          platform: environment.platform,
        }),
      catch: (cause) =>
        new DesktopAuthBridgeInitializationError({
          stateDir: environment.stateDir,
          isDevelopment: environment.isDevelopment,
          cause,
        }),
    }),
    (bridge) =>
      Effect.try({
        try: () => bridge.cleanup(),
        catch: (cause) =>
          new DesktopAuthBridgeCleanupError({
            stateDir: environment.stateDir,
            isDevelopment: environment.isDevelopment,
            cause,
          }),
      }).pipe(Effect.orDie),
  );

  return DesktopAuth.of({
    configure: Effect.gen(function* () {
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
      const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
      const runPromise = Effect.runPromiseWith(context);

      // A secondary instance has handed its links to the primary through
      // `second-instance`; app.quit() is asynchronous, so stop bootstrap here
      // before whenReady can fire.
      if (!bridge.isPrimaryInstance) {
        yield* electronApp.quit;
        return yield* Effect.interrupt;
      }

      const startProviderAuthHandoff = (value: string | undefined) => {
        if (!value) return false;
        const request = readCodexAuthHandoff(value, environment.isDevelopment);
        if (!request) return false;
        void runPromise(
          Effect.gen(function* () {
            yield* electronApp.whenReady;
            yield* Effect.tryPromise({
              try: () =>
                receiveCodexAuthCallback(
                  request.authorizationUrl,
                  (url) => runPromise(shell.openExternal(url)),
                  (callbackUrl) => codexAuthDeliveryUrl(request, callbackUrl),
                ),
              catch: () =>
                new CodexAuthCallbackError({
                  detail:
                    "Could not receive hosted web ChatGPT sign-in. Retry or use the redirect URL in the web app.",
                }),
            });
          }).pipe(
            Effect.catch(() => Effect.logWarning("Could not complete ChatGPT desktop handoff.")),
          ),
        );
        return true;
      };
      const resumeProviderAuth = (value: string | undefined) => {
        const destination = providerAuthReturnUrl(value);
        const expectedOrigin = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}://app`;
        if (!destination?.startsWith(`${expectedOrigin}/`)) return false;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isNone(mainWindow)) return;
            yield* Effect.promise(() => mainWindow.value.loadURL(destination));
            yield* electronWindow.reveal(mainWindow.value);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not return to provider setup", cause),
            ),
          ),
        );
        return true;
      };
      // Prompt links and thread links (`haven://new?…`, `haven://threads/…`) reach the
      // renderer through the same queue as web links; it routes them in the app.
      const openAppLink = (value: string | undefined) => {
        if (!value || promptLinkAppPath(value) === null) return false;
        void runPromise(webLinks.receive(value));
        return true;
      };
      const args = yield* HostProcess.Arguments;
      args.some((value) => startProviderAuthHandoff(value) || openAppLink(value));
      // As the default browser, macOS hands Haven every web link through the same event.
      const openWebLink = (url: string) => {
        if (!DesktopWebLinks.isWebLink(url)) return false;
        void runPromise(webLinks.receive(url));
        return true;
      };
      yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
        if (
          startProviderAuthHandoff(url) ||
          resumeProviderAuth(url) ||
          openWebLink(url) ||
          openAppLink(url)
        )
          event.preventDefault();
      });
      // A browser opens HTML files too, which macOS hands over by path.
      yield* electronApp.on("open-file", (event: { preventDefault: () => void }, path: string) => {
        if (!DesktopWebLinks.isWebPageFile(path)) return;
        event.preventDefault();
        void runPromise(webLinks.receive(NodeURL.pathToFileURL(path).href));
      });
      yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
        if (
          argv?.some(
            (value) =>
              startProviderAuthHandoff(value) || resumeProviderAuth(value) || openAppLink(value),
          )
        )
          return;
        void runPromise(
          Effect.gen(function* () {
            const mainWindow = yield* electronWindow.currentMainOrFirst;
            if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
          }),
        );
      });
    }).pipe(Effect.withSpan("desktop.auth.configure")),
  });
});

export const layer = Layer.effect(DesktopAuth, make);
