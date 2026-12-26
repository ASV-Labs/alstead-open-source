import * as Option from "effect/Option";
import * as Electron from "electron";

import * as ElectronShell from "../electron/ElectronShell.ts";
import { HERD_PANEL_SHOWN_CHANNEL } from "../ipc/channels.ts";

/**
 * The Herd panel: a small floating window from the menu-bar item (or a global
 * shortcut) that lists threads finished-first with their last message and
 * sends the next prompt without opening Workshop. It is a separate window
 * running the web app's `/herd` page; the main window is never touched.
 */

export const HERD_PANEL_WIDTH = 380;
export const HERD_PANEL_HEIGHT = 540;
/** Gap between the menu bar (or screen edge) and the panel. */
const HERD_PANEL_MARGIN = 6;

export interface HerdPanelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Where the panel opens. Under the menu-bar item, centred on it, when the
 * item's bounds are known; otherwise at the top right of the work area of
 * the display the pointer is on. Always inside that work area.
 */
export function resolveHerdPanelPosition(input: {
  readonly anchor: HerdPanelRect | null;
  readonly workArea: HerdPanelRect;
  readonly width?: number;
  readonly height?: number;
}): { readonly x: number; readonly y: number } {
  const width = input.width ?? HERD_PANEL_WIDTH;
  const height = input.height ?? HERD_PANEL_HEIGHT;
  const area = input.workArea;
  const anchor =
    input.anchor !== null && input.anchor.width > 0 && input.anchor.height > 0
      ? input.anchor
      : null;
  const preferredX =
    anchor === null
      ? area.x + area.width - width - HERD_PANEL_MARGIN
      : Math.round(anchor.x + anchor.width / 2 - width / 2);
  const preferredY =
    anchor === null
      ? area.y + HERD_PANEL_MARGIN
      : Math.max(anchor.y + anchor.height, area.y) + HERD_PANEL_MARGIN;
  const minX = area.x + HERD_PANEL_MARGIN;
  const maxX = area.x + area.width - width - HERD_PANEL_MARGIN;
  const minY = area.y;
  const maxY = area.y + area.height - height - HERD_PANEL_MARGIN;
  return {
    x: Math.round(Math.min(Math.max(preferredX, minX), Math.max(minX, maxX))),
    y: Math.round(Math.min(Math.max(preferredY, minY), Math.max(minY, maxY))),
  };
}

/** The web app's route for the panel, relative to the app's base URL. */
export function herdPanelUrl(applicationUrl: string): string {
  return new URL("herd", applicationUrl.endsWith("/") ? applicationUrl : `${applicationUrl}/`).href;
}

export interface HerdPanelWindowOptions {
  readonly platform: NodeJS.Platform;
  readonly applicationUrl: string;
  readonly preloadPath: string;
  /** Read when the panel window is created. */
  readonly backgroundColor: () => string;
  readonly title: string;
}

let panel: Electron.BrowserWindow | null = null;
// When the panel last hid. A click on the menu-bar item blurs (and so hides)
// an open panel before the click arrives; the toggle then reads that as close.
let lastHiddenAt = 0;

/** True for the Herd panel's window. Main-window lookups skip it. */
export function isHerdPanelWindow(window: Electron.BrowserWindow | null | undefined): boolean {
  return window != null && panel !== null && !panel.isDestroyed() && window.id === panel.id;
}

export function isHerdPanelVisible(): boolean {
  return panel !== null && !panel.isDestroyed() && panel.isVisible();
}

function createPanel(options: HerdPanelWindowOptions): Electron.BrowserWindow {
  const window = new Electron.BrowserWindow({
    width: HERD_PANEL_WIDTH,
    height: HERD_PANEL_HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    roundedCorners: true,
    backgroundColor: options.backgroundColor(),
    title: `${options.title} — Herd`,
    ...(options.platform === "darwin" ? { type: "panel" as const } : {}),
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Above other apps' windows, full-screen ones included, like a menu-bar popover.
  window.setAlwaysOnTop(true, "pop-up-menu");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.on("blur", () => {
    if (!window.isDestroyed() && !window.webContents.isDevToolsOpened()) {
      hidePanel();
    }
  });
  window.on("closed", () => {
    if (panel === window) panel = null;
  });
  // Links inside the panel open in the browser via strict URL validation, never in the panel.
  const panelUrl = herdPanelUrl(options.applicationUrl);
  const panelOrigin = new URL(panelUrl).origin;
  window.webContents.setWindowOpenHandler(({ url }) => {
    const safeExternal = ElectronShell.parseSafeExternalUrl(url);
    if (Option.isSome(safeExternal)) {
      void Electron.shell.openExternal(safeExternal.value);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    let targetOrigin: string | null = null;
    try {
      targetOrigin = new URL(url).origin;
    } catch {
      targetOrigin = null;
    }
    if (targetOrigin !== panelOrigin) {
      event.preventDefault();
      const safeExternal = ElectronShell.parseSafeExternalUrl(url);
      if (Option.isSome(safeExternal)) {
        void Electron.shell.openExternal(safeExternal.value);
      }
    }
  });
  void window.loadURL(panelUrl).catch(() => undefined);
  return window;
}

function workAreaFor(anchor: HerdPanelRect | null): HerdPanelRect {
  const point =
    anchor !== null
      ? { x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height / 2 }
      : Electron.screen.getCursorScreenPoint();
  return Electron.screen.getDisplayNearestPoint(point).workArea;
}

export function showHerdPanel(options: HerdPanelWindowOptions, anchor: HerdPanelRect | null): void {
  if (panel === null || panel.isDestroyed()) panel = createPanel(options);
  const window = panel;
  const position = resolveHerdPanelPosition({ anchor, workArea: workAreaFor(anchor) });
  window.setBounds({ ...position, width: HERD_PANEL_WIDTH, height: HERD_PANEL_HEIGHT });
  const reveal = () => {
    if (window.isDestroyed()) return;
    window.show();
    window.focus();
    window.webContents.send(HERD_PANEL_SHOWN_CHANNEL);
  };
  if (window.webContents.isLoadingMainFrame()) window.webContents.once("did-finish-load", reveal);
  else reveal();
}

function hidePanel(): void {
  if (panel === null || panel.isDestroyed() || !panel.isVisible()) return;
  lastHiddenAt = performance.now();
  panel.hide();
}

export function hideHerdPanel(): void {
  hidePanel();
}

/** Opens the panel, or hides it when it is already showing. */
export function toggleHerdPanel(
  options: HerdPanelWindowOptions,
  anchor: HerdPanelRect | null,
): void {
  if (isHerdPanelVisible()) {
    hidePanel();
    return;
  }
  if (performance.now() - lastHiddenAt < 250) return;
  showHerdPanel(options, anchor);
}

export function destroyHerdPanel(): void {
  if (panel !== null && !panel.isDestroyed()) panel.destroy();
  panel = null;
}
