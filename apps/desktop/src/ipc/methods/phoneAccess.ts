import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import {
  makePhoneAccessKeepAwake,
  type PhoneAccessKeepAwakeState,
} from "../../power/phoneAccessKeepAwake.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const PhoneAccessConfiguration = Schema.Struct({
  reachable: Schema.Boolean,
  keepAwake: Schema.Boolean,
});

const PhoneAccessState = Schema.Struct({
  onAC: Schema.Boolean,
  holding: Schema.Boolean,
});

function toRendererState(state: PhoneAccessKeepAwakeState): typeof PhoneAccessState.Type {
  return { onAC: state.onAC, holding: state.holding };
}

function broadcast(state: PhoneAccessKeepAwakeState): void {
  for (const window of Electron.BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(IpcChannels.PHONE_ACCESS_STATE_CHANNEL, toRendererState(state));
    }
  }
}

/**
 * Holds `prevent-app-suspension` while Use from your phone is on, the keep-awake preference is
 * on, and the computer is on AC power. Released on battery, when either goes off, and on quit.
 */
export const installPhoneAccess = Effect.fn("desktop.ipc.installPhoneAccess")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const app = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const keepAwake = makePhoneAccessKeepAwake(
    Electron.powerSaveBlocker,
    !(yield* powerMonitor.isOnBatteryPower),
  );

  yield* powerMonitor.onSimpleEvent("on-ac", () => broadcast(keepAwake.setOnAC(true)));
  yield* powerMonitor.onSimpleEvent("on-battery", () => broadcast(keepAwake.setOnAC(false)));
  yield* app.on("before-quit", keepAwake.release);
  yield* Effect.addFinalizer(() => Effect.sync(keepAwake.release));

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.PHONE_ACCESS_CONFIGURE_CHANNEL,
      payload: PhoneAccessConfiguration,
      result: PhoneAccessState,
      handler: (configuration) =>
        Effect.sync(() => toRendererState(keepAwake.configure(configuration))),
    }),
  );
});
