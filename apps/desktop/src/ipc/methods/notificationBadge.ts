import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "@alstead/shared/HostProcess";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_NOTIFICATION_BADGE_CHANNEL } from "../channels.ts";
import { isHaloOverlayWindow } from "../../halo/HaloOverlay.ts";
import { isHerdPanelWindow } from "../../window/HerdPanel.ts";

// Menu-bar glyph: a ring with a core, black on transparent, so macOS can tint
// it as a template image. 16px and 32px (@2x) renditions.
const TRAY_TEMPLATE_1X =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAgklEQVR42mNgoBFwBOIeIN4ExT1QMYJABqrhPw68CaoGp+ZbUIU3gLgQiK2guBAq9h+qBqshMJuX4nHhUiSXYPgZZjMyMIBiZABzCUqY9EAFC5HE5iL5fS6SeCFUrAeb862QbEYPQJhLrLB5g2IDKPYCxYFIcTRSJSFRnJSpkplIBgC5wFRFfdh/QgAAAABJRU5ErkJggg==";
const TRAY_TEMPLATE_2X =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABBklEQVR42u1Xuw2EMAyluxEySESXAdghE1BQsQAFs9ClRxnjZqG/80muIsfyBZCt01l6Ddjx33G67k9t1AMiYEJE/HYrDYANcABeFRzIM1ztbWaU1pCviMrUoLjE1Kp8YQ7dAStgRKz4rca/XOX5R5Fj5BzynIpETwg/Af4LBzzKlOeIaiITyl1DCh1hRJa0Wmm1P1HEnjiPbdGNyHmNAmBGBIavrImNM6AcMlToH4BEeJbwH5WKcliJim+v8CWm3VJFZpcUYxSEPwgGTxCkIUp6fyR4ZoEBMyE3SmaCugHqKVAvQvU2NDGI1Eex+mVk4jpWX0hMrGQmllITa7mJh4mZp9lv0htXGFRcbqGBUQAAAABJRU5ErkJggg==";

let tray: Electron.Tray | null = null;
let trayCount = 0;
// Set by the Herd panel while it is on: a click opens the panel instead of
// bringing the main window forward.
let trayClickHandler: ((bounds: Electron.Rectangle | null) => void) | null = null;

export function setTrayClickHandler(
  handler: ((bounds: Electron.Rectangle | null) => void) | null,
): void {
  trayClickHandler = handler;
}

/** The menu-bar item's bounds, for placing the Herd panel under it. */
export function getTrayBounds(): Electron.Rectangle | null {
  if (tray === null || tray.isDestroyed()) return null;
  try {
    return tray.getBounds();
  } catch {
    return null;
  }
}

function trayImage(): Electron.NativeImage {
  const image = Electron.nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, dataURL: TRAY_TEMPLATE_1X });
  image.addRepresentation({ scaleFactor: 2, dataURL: TRAY_TEMPLATE_2X });
  image.setTemplateImage(true);
  return image;
}

/** The menu-bar item shows how many threads are waiting on the user, next to
    the glyph, whether or not a Workshop window is focused. Clicking it opens
    the Herd panel, or brings the main window forward when the panel is off. macOS only: elsewhere the dock or taskbar badge
    already carries the count. */
function applyTrayCount(count: number): void {
  trayCount = count;
  if (tray === null || tray.isDestroyed()) return;
  tray.setTitle(count > 0 ? String(count) : "", { fontType: "monospacedDigit" });
  tray.setToolTip(
    count === 0
      ? "Alstead Workshop"
      : count === 1
        ? "1 thread is waiting on you"
        : `${count} threads are waiting on you`,
  );
}

const NotificationBadge = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 })),
  image: Schema.NullOr(
    Schema.String.check(
      Schema.isMaxLength(16_384),
      Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
    ),
  ),
});

export function applyNotificationBadge(
  platform: NodeJS.Platform,
  { count, image }: typeof NotificationBadge.Type,
): void {
  try {
    applyTrayCount(count);
    if (Electron.BrowserWindow.getFocusedWindow()) count = 0;
    if (platform === "win32") {
      const overlay = count > 0 && image ? Electron.nativeImage.createFromDataURL(image) : null;
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !isHaloOverlayWindow(window)) {
          window.setOverlayIcon(
            overlay?.isEmpty() ? null : overlay,
            count > 0 ? `${count} threads with new notifications` : "",
          );
        }
      }
    } else if (platform === "darwin" || platform === "linux") {
      Electron.app.setBadgeCount(count);
    }
  } catch (error) {
    Effect.runSync(Effect.logWarning("Could not update notification badge", error));
  }
}

export const installNotificationBadge = Effect.fn("desktop.ipc.installNotificationBadge")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const app = yield* ElectronApp.ElectronApp;
    const platform = yield* HostProcess.Platform;
    if (platform === "darwin" && tray === null) {
      try {
        tray = new Electron.Tray(trayImage());
        tray.setToolTip("Alstead Workshop");
        tray.on("click", (_event, bounds) => {
          if (trayClickHandler !== null) {
            trayClickHandler(bounds ?? getTrayBounds());
            return;
          }
          const window = Electron.BrowserWindow.getAllWindows().find(
            (w) => !w.isDestroyed() && !isHerdPanelWindow(w) && !isHaloOverlayWindow(w),
          );
          if (window === undefined) {
            // No window open: the dock "activate" path creates the main one.
            Electron.app.emit("activate");
            return;
          }
          if (window.isMinimized()) window.restore();
          window.show();
          window.focus();
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            tray?.destroy();
            tray = null;
          }),
        );
      } catch (error) {
        yield* Effect.logWarning("Could not create the menu-bar item", error);
      }
    }
    const clear = () => {
      // The dock badge clears on focus; the menu-bar count stays true.
      const keep = trayCount;
      applyNotificationBadge(platform, { count: 0, image: null });
      applyTrayCount(keep);
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !isHaloOverlayWindow(window)) {
          window.webContents.send(SET_NOTIFICATION_BADGE_CHANNEL);
        }
      }
    };
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: SET_NOTIFICATION_BADGE_CHANNEL,
        payload: NotificationBadge,
        result: Schema.Void,
        handler: (badge) =>
          Effect.sync(() => {
            applyTrayCount(badge.count);
            if (badge.count > 0 && Electron.BrowserWindow.getFocusedWindow()) clear();
            else applyNotificationBadge(platform, badge);
          }),
      }),
    );
    yield* app.on("browser-window-focus", clear);
    yield* app.on("before-quit", clear);
    yield* Effect.addFinalizer(() => Effect.sync(clear));
  },
);
