import * as HostProcess from "@alstead/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import {
  destroyHerdPanel,
  hideHerdPanel,
  toggleHerdPanel,
  type HerdPanelWindowOptions,
} from "../../window/HerdPanel.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { setTrayClickHandler } from "./notificationBadge.ts";

const HerdConfiguration = Schema.Struct({
  /** Clicking the menu-bar item opens the panel. Off: it brings Workshop forward. */
  enabled: Schema.Boolean,
  /** Electron accelerator that opens the panel from any app, or null for none. */
  shortcut: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
});

const HerdConfigurationResult = Schema.Struct({
  /** False when the shortcut is taken by the system or another app. */
  shortcutRegistered: Schema.Boolean,
});

const HerdThreadTarget = Schema.Struct({
  environmentId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  threadId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

let panelOptions: HerdPanelWindowOptions | null = null;
let registeredShortcut: string | null = null;

const resolvePanelOptions = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const runSync = Effect.runSyncWith(
    yield* Effect.context<DesktopAppSettings.DesktopAppSettings | ElectronTheme.ElectronTheme>(),
  );
  // Read when the panel is created, not when Herd is configured, so it opens in the theme the
  // client is wearing by then.
  const readBackgroundColor = Effect.gen(function* () {
    const { windowBackground } = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
    const dark = yield* (yield* ElectronTheme.ElectronTheme).shouldUseDarkColors;
    return DesktopWindow.resolveWindowBackgroundColor(windowBackground, dark);
  });
  return {
    platform: yield* HostProcess.Platform,
    applicationUrl: getDesktopUrl(environment.isDevelopment),
    preloadPath: environment.preloadPath,
    backgroundColor: () => runSync(readBackgroundColor),
    title: environment.displayName,
  } satisfies HerdPanelWindowOptions;
});

function togglePanelAt(bounds: Electron.Rectangle | null): void {
  if (panelOptions !== null) toggleHerdPanel(panelOptions, bounds);
}

function applyShortcut(shortcut: string | null): boolean {
  if (registeredShortcut === shortcut) return true;
  if (registeredShortcut !== null) {
    try {
      Electron.globalShortcut.unregister(registeredShortcut);
    } catch {
      // Already gone.
    }
    registeredShortcut = null;
  }
  if (shortcut === null) return true;
  try {
    // A shortcut opens the panel where the pointer is, not under the menu bar.
    if (!Electron.globalShortcut.register(shortcut, () => togglePanelAt(null))) return false;
  } catch {
    return false;
  }
  registeredShortcut = shortcut;
  return true;
}

/**
 * The renderer sends the user's Herd settings on boot and whenever they
 * change. Until it does, the menu-bar item keeps its 1.0.5 behaviour.
 */
export const configureHerd = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HERD_CONFIGURE_CHANNEL,
  requireMainWindow: true,
  payload: HerdConfiguration,
  result: HerdConfigurationResult,
  handler: Effect.fn("desktop.ipc.herd.configure")(function* (configuration) {
    panelOptions ??= yield* resolvePanelOptions;
    setTrayClickHandler(configuration.enabled ? togglePanelAt : null);
    if (!configuration.enabled) {
      destroyHerdPanel();
      applyShortcut(null);
      return { shortcutRegistered: configuration.shortcut === null };
    }
    return { shortcutRegistered: applyShortcut(configuration.shortcut) };
  }),
});

/** The panel asks for a thread in the main window: hide, reveal, navigate. */
export const openHerdThread = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HERD_OPEN_THREAD_CHANNEL,
  requireMainWindow: false,
  payload: HerdThreadTarget,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.herd.openThread")(function* (target) {
    hideHerdPanel();
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const main = yield* desktopWindow.revealOrCreateMain.pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (main === null || main.isDestroyed()) return;
    const send = () => {
      if (!main.isDestroyed())
        main.webContents.send(IpcChannels.HERD_NAVIGATE_THREAD_CHANNEL, target);
    };
    if (main.webContents.isLoadingMainFrame()) main.webContents.once("did-finish-load", send);
    else send();
  }),
});

export const hideHerd = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HERD_HIDE_CHANNEL,
  requireMainWindow: false,
  payload: Schema.Void,
  result: Schema.Void,
  handler: () => Effect.sync(hideHerdPanel),
});

/** Releases the shortcut and the panel when the app shuts down. */
export const installHerdPanelCleanup = Effect.fn("desktop.ipc.herd.installCleanup")(function* () {
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      setTrayClickHandler(null);
      applyShortcut(null);
      destroyHerdPanel();
    }),
  );
});
