import {
  HaloOverlayEvent,
  type DesktopHaloApprovalDecisionEvent,
  type DesktopHaloHudActionEvent,
  type HaloPoint,
} from "@alstead/contracts";
import * as Electron from "electron";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  HALO_APPROVAL_DECISION_CHANNEL,
  HALO_EMERGENCY_KILL_CHANNEL,
  HALO_HUD_ACTION_CHANNEL,
  HALO_OVERLAY_APPROVAL_DECISION_CHANNEL,
  HALO_OVERLAY_EMERGENCY_KILL_CHANNEL,
  HALO_OVERLAY_EVENT_CHANNEL,
  HALO_OVERLAY_HUD_ACTION_CHANNEL,
  HALO_OVERLAY_INTERACTIVE_CHANNEL,
} from "../ipc/channels.ts";
import { buildHaloOverlayDataUrl } from "./haloOverlayHtml.ts";

export const HALO_EMERGENCY_KILL_ACCELERATOR = "CommandOrControl+Shift+Escape";

export function getHaloEmergencyKillCandidates(platform: NodeJS.Platform): readonly string[] {
  if (platform === "darwin") {
    return ["CommandOrControl+Shift+Escape", "Control+Alt+Escape", "CommandOrControl+Shift+X"];
  }
  // Windows reserves Ctrl+Shift+Esc for Task Manager; prefer Ctrl+Alt+Esc there.
  return ["Control+Alt+Escape", "CommandOrControl+Shift+X", "CommandOrControl+Shift+Escape"];
}

export function formatHaloKillShortcutLabel(
  accelerator: string,
  platform: NodeJS.Platform,
): string {
  const isMac = platform === "darwin";
  return accelerator
    .split("+")
    .map((token) => {
      switch (token) {
        case "CommandOrControl":
          return isMac ? "⌘" : "Ctrl";
        case "Control":
          return isMac ? "⌃" : "Ctrl";
        case "Alt":
          return isMac ? "⌥" : "Alt";
        case "Shift":
          return "Shift";
        case "Escape":
          return "Esc";
        default:
          return token;
      }
    })
    .join(isMac ? " " : "+");
}

export interface HaloDisplayRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HaloOverlayDisplay {
  readonly id: number;
  readonly bounds: HaloDisplayRect;
}

export interface HaloOverlayCardSize {
  readonly width: number;
  readonly height: number;
}

export const DEFAULT_APPROVAL_CARD_SIZE: HaloOverlayCardSize = {
  width: 344,
  height: 196,
};

export const HaloApprovalDecisionSchema = Schema.Struct({
  id: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty()),
  decision: Schema.Literals(["allow", "deny"]),
  grantForConversation: Schema.optional(Schema.Boolean),
});

const decodeOverlayEventOption = Schema.decodeUnknownOption(HaloOverlayEvent);
const decodeApprovalDecisionOption = Schema.decodeUnknownOption(HaloApprovalDecisionSchema);

export function validateHaloOverlayEvent(raw: unknown): HaloOverlayEvent | null {
  return Option.getOrNull(decodeOverlayEventOption(raw));
}

export function validateHaloApprovalDecision(
  raw: unknown,
): DesktopHaloApprovalDecisionEvent | null {
  const decoded = Option.getOrNull(decodeApprovalDecisionOption(raw));
  if (decoded === null) return null;
  return decoded.grantForConversation === undefined
    ? { id: decoded.id, decision: decoded.decision }
    : {
        id: decoded.id,
        decision: decoded.decision,
        grantForConversation: decoded.grantForConversation,
      };
}

/**
 * Clamps the Approval HUD card cleanly inside a viewport while anchoring it near
 * `point` (flipping left/above when near the right/bottom edges).
 */
export function clampApprovalCardPosition(
  point: HaloPoint | null,
  viewport: { readonly width: number; readonly height: number },
  cardSize: HaloOverlayCardSize = DEFAULT_APPROVAL_CARD_SIZE,
  margin = 16,
  offset = 18,
): HaloPoint {
  const safeMargin = Math.max(0, margin);
  const maxX = Math.max(safeMargin, viewport.width - cardSize.width - safeMargin);
  const maxY = Math.max(safeMargin, viewport.height - cardSize.height - safeMargin);

  if (point === null || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return {
      x: Math.round(Math.min(maxX, Math.max(safeMargin, (viewport.width - cardSize.width) / 2))),
      y: Math.round(Math.min(maxY, safeMargin + 24)),
    };
  }

  let x = point.x + offset;
  if (x + cardSize.width + safeMargin > viewport.width) {
    x = point.x - cardSize.width - offset;
  }
  let y = point.y + offset;
  if (y + cardSize.height + safeMargin > viewport.height) {
    y = point.y - cardSize.height - offset;
  }

  return {
    x: Math.round(Math.min(maxX, Math.max(safeMargin, x))),
    y: Math.round(Math.min(maxY, Math.max(safeMargin, y))),
  };
}

export function mapGlobalPointToDisplayLocal(
  point: HaloPoint,
  displayBounds: HaloDisplayRect,
): HaloPoint {
  return {
    x: point.x - displayBounds.x,
    y: point.y - displayBounds.y,
  };
}

export function displayContainsPoint(displayBounds: HaloDisplayRect, point: HaloPoint): boolean {
  return (
    point.x >= displayBounds.x &&
    point.y >= displayBounds.y &&
    point.x < displayBounds.x + displayBounds.width &&
    point.y < displayBounds.y + displayBounds.height
  );
}

export function findDisplayForPoint(
  point: HaloPoint | null,
  displays: readonly HaloOverlayDisplay[],
  primaryDisplay: HaloOverlayDisplay,
): HaloOverlayDisplay {
  if (point === null) {
    return primaryDisplay;
  }
  const containing = displays.find((display) => displayContainsPoint(display.bounds, point));
  if (containing !== undefined) {
    return containing;
  }
  // Nearest display fallback when a coordinate sits slightly outside virtual display bounds.
  let best = primaryDisplay;
  let bestDistanceSq = Number.POSITIVE_INFINITY;
  for (const display of displays) {
    const cx = Math.min(
      Math.max(point.x, display.bounds.x),
      display.bounds.x + display.bounds.width,
    );
    const cy = Math.min(
      Math.max(point.y, display.bounds.y),
      display.bounds.y + display.bounds.height,
    );
    const distSq = (point.x - cx) ** 2 + (point.y - cy) ** 2;
    if (distSq < bestDistanceSq) {
      bestDistanceSq = distSq;
      best = display;
    }
  }
  return best;
}

export function extractEventPoint(event: HaloOverlayEvent): HaloPoint | null {
  switch (event.type) {
    case "ink.update":
      return typeof event.x === "number" && typeof event.y === "number"
        ? { x: event.x, y: event.y }
        : null;
    case "ink.click":
      return { x: event.x, y: event.y };
    case "shape.add": {
      const shape = event.shape;
      switch (shape.kind) {
        case "circle":
        case "text":
          return { x: shape.x, y: shape.y };
        case "arrow":
          return shape.from;
        case "rect":
          return { x: shape.rect.x, y: shape.rect.y };
        case "stroke":
          return shape.points[0] ?? null;
      }
    }
    case "approval.show":
      return event.approval.targetPoint;
    case "ink.pause":
    case "shape.clear":
    case "approval.hide":
    case "hud.state":
      return null;
  }
}

export function localizeOverlayEventForDisplay(
  event: HaloOverlayEvent,
  displayBounds: HaloDisplayRect,
): HaloOverlayEvent {
  if (displayBounds.x === 0 && displayBounds.y === 0) {
    return event;
  }

  switch (event.type) {
    case "ink.update":
      if (typeof event.x !== "number" || typeof event.y !== "number") {
        return event;
      }
      return {
        ...event,
        x: event.x - displayBounds.x,
        y: event.y - displayBounds.y,
      };
    case "ink.click":
      return {
        ...event,
        x: event.x - displayBounds.x,
        y: event.y - displayBounds.y,
      };
    case "shape.add": {
      const shape = event.shape;
      switch (shape.kind) {
        case "circle":
          return {
            type: "shape.add",
            shape: {
              ...shape,
              x: shape.x - displayBounds.x,
              y: shape.y - displayBounds.y,
            },
          };
        case "text":
          return {
            type: "shape.add",
            shape: {
              ...shape,
              x: shape.x - displayBounds.x,
              y: shape.y - displayBounds.y,
            },
          };
        case "arrow":
          return {
            type: "shape.add",
            shape: {
              ...shape,
              from: mapGlobalPointToDisplayLocal(shape.from, displayBounds),
              to: mapGlobalPointToDisplayLocal(shape.to, displayBounds),
            },
          };
        case "rect":
          return {
            type: "shape.add",
            shape: {
              ...shape,
              rect: {
                ...shape.rect,
                x: shape.rect.x - displayBounds.x,
                y: shape.rect.y - displayBounds.y,
              },
            },
          };
        case "stroke":
          return {
            type: "shape.add",
            shape: {
              ...shape,
              points: shape.points.map((point) =>
                mapGlobalPointToDisplayLocal(point, displayBounds),
              ),
            },
          };
      }
    }
    case "approval.show":
      if (event.approval.targetPoint === null) {
        return event;
      }
      return {
        type: "approval.show",
        approval: {
          ...event.approval,
          targetPoint: mapGlobalPointToDisplayLocal(event.approval.targetPoint, displayBounds),
        },
      };
    case "ink.pause":
    case "shape.clear":
    case "approval.hide":
    case "hud.state":
      return event;
  }
}

// Track created overlay BrowserWindows so main-window lookups and appearance sync skip them.
const overlayWindowRegistry = new WeakSet<object>();

export function isHaloOverlayWindow(window: Electron.BrowserWindow | null | undefined): boolean {
  return window != null && overlayWindowRegistry.has(window);
}

export interface HaloOverlayWebContentsLike {
  readonly mainFrame: unknown;
  send(channel: string, ...args: unknown[]): void;
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
  on(event: "will-navigate", listener: (event: { preventDefault(): void }) => void): void;
  once(event: "did-finish-load", listener: () => void): void;
}

export interface HaloOverlayBrowserWindowLike {
  readonly webContents: HaloOverlayWebContentsLike;
  isDestroyed(): boolean;
  destroy(): void;
  setBounds(bounds: HaloDisplayRect, animate?: boolean): void;
  setAlwaysOnTop(flag: boolean, level?: "screen-saver"): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: {
      readonly visibleOnFullScreen?: boolean;
      readonly skipTransformProcessType?: boolean;
    },
  ): void;
  setContentProtection?(enable: boolean): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { readonly forward?: boolean }): void;
  showInactive(): void;
  loadURL(url: string): Promise<void>;
  once(event: "closed", listener: () => void): void;
}

export interface HaloOverlayIpcEventLike {
  readonly sender: unknown;
  readonly senderFrame?: unknown;
}

export interface HaloOverlayIpcMainLike {
  on(channel: string, listener: (event: HaloOverlayIpcEventLike, ...args: unknown[]) => void): void;
  removeListener(
    channel: string,
    listener: (event: HaloOverlayIpcEventLike, ...args: unknown[]) => void,
  ): void;
}

export interface HaloOverlayGlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface HaloOverlayScreenLike {
  getPrimaryDisplay(): HaloOverlayDisplay;
  getAllDisplays(): readonly HaloOverlayDisplay[];
  on?(
    event: "display-added" | "display-removed" | "display-metrics-changed",
    listener: () => void,
  ): void;
  removeListener?(
    event: "display-added" | "display-removed" | "display-metrics-changed",
    listener: () => void,
  ): void;
}

export interface HaloOverlayRuntimeDeps {
  readonly platform: NodeJS.Platform;
  readonly preloadPath: string;
  readonly createBrowserWindow: (
    options: Electron.BrowserWindowConstructorOptions,
  ) => HaloOverlayBrowserWindowLike;
  readonly screen: HaloOverlayScreenLike;
  readonly globalShortcut: HaloOverlayGlobalShortcutLike;
  readonly ipcMain: HaloOverlayIpcMainLike;
  readonly broadcastToRenderers: (channel: string, ...args: readonly unknown[]) => void;
  readonly onEmergencyKill?: () => void;
  readonly onWarning?: (message: string, cause?: unknown) => void;
}

interface OverlayWindowEntry {
  display: HaloOverlayDisplay;
  readonly window: HaloOverlayBrowserWindowLike;
  loaded: boolean;
  readonly pendingEvents: HaloOverlayEvent[];
}

export function createElectronHaloOverlayDeps(input: {
  readonly platform: NodeJS.Platform;
  readonly preloadPath: string;
  readonly broadcastToRenderers?: (channel: string, ...args: readonly unknown[]) => void;
  readonly onEmergencyKill?: () => void;
  readonly onWarning?: (message: string, cause?: unknown) => void;
}): HaloOverlayRuntimeDeps {
  const defaultBroadcast = (channel: string, ...args: readonly unknown[]) => {
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !isHaloOverlayWindow(window)) {
        window.webContents.send(channel, ...args);
      }
    }
  };
  return {
    platform: input.platform,
    preloadPath: input.preloadPath,
    createBrowserWindow: (options) =>
      new Electron.BrowserWindow(options) as unknown as HaloOverlayBrowserWindowLike,
    screen: Electron.screen as unknown as HaloOverlayScreenLike,
    globalShortcut: Electron.globalShortcut,
    ipcMain: Electron.ipcMain as unknown as HaloOverlayIpcMainLike,
    broadcastToRenderers: input.broadcastToRenderers ?? defaultBroadcast,
    ...(input.onEmergencyKill ? { onEmergencyKill: input.onEmergencyKill } : {}),
    ...(input.onWarning ? { onWarning: input.onWarning } : {}),
  };
}

/**
 * Manages transparent, frameless, non-focusable (`focusable: false`) click-through
 * HALO overlay BrowserWindows across displays, hover-only interactivity for
 * the Approval HUD, and the global emergency kill switch (`CommandOrControl+Shift+Escape`).
 */
export class HaloOverlayController {
  private readonly deps: HaloOverlayRuntimeDeps;
  private enabled = false;
  private shortcutRegistered = false;
  private registeredAccelerator: string | null = null;
  private ipcInstalled = false;
  private screenListenersInstalled = false;
  private readonly windows = new Map<number, OverlayWindowEntry>();
  private readonly activeApprovals = new Map<string, number>();
  private activeHudDisplayId: number | null = null;
  private lastHudEvent: HaloOverlayEvent | null = null;
  private lastInkDisplayId: number | null = null;

  private readonly onInteractive = (event: HaloOverlayIpcEventLike, rawInteractive: unknown) => {
    const entry = this.findTrustedEntry(event);
    if (entry === null || entry.window.isDestroyed()) return;
    const requestedInteractive = rawInteractive === true;
    const hasInteractiveSurface =
      this.displayHasActiveApproval(entry.display.id) ||
      this.activeHudDisplayId === entry.display.id;
    if (requestedInteractive && hasInteractiveSurface) {
      entry.window.setIgnoreMouseEvents(false);
    } else {
      entry.window.setIgnoreMouseEvents(true, { forward: true });
    }
  };

  private readonly onHudAction = (event: HaloOverlayIpcEventLike, rawPayload: unknown) => {
    const entry = this.findTrustedEntry(event);
    if (entry === null) return;
    if (typeof rawPayload !== "object" || rawPayload === null) return;
    const action = (rawPayload as { action?: unknown }).action;
    if (action !== "toggle-mute" && action !== "open-settings" && action !== "disarm") return;
    const validated: DesktopHaloHudActionEvent = { action };
    if (action === "open-settings") {
      try {
        for (const win of Electron.BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !isHaloOverlayWindow(win)) {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
            break;
          }
        }
      } catch {
        // Ignore in headless unit tests where Electron.BrowserWindow is unavailable.
      }
    }
    this.deps.broadcastToRenderers(HALO_HUD_ACTION_CHANNEL, validated);
  };

  private readonly onApprovalDecision = (event: HaloOverlayIpcEventLike, rawDecision: unknown) => {
    const entry = this.findTrustedEntry(event);
    if (entry === null) return;
    const decision = validateHaloApprovalDecision(rawDecision);
    if (decision === null) return;

    this.activeApprovals.delete(decision.id);
    this.resetAllMouseIgnore();
    this.sendToAllOverlayWindows({ type: "approval.hide", id: decision.id });
    this.deps.broadcastToRenderers(HALO_APPROVAL_DECISION_CHANNEL, decision);
  };

  private readonly onOverlayEmergencyKill = (event: HaloOverlayIpcEventLike) => {
    const entry = this.findTrustedEntry(event);
    if (entry === null) return;
    this.triggerEmergencyKill();
  };

  private readonly onDisplaysChanged = () => {
    if (!this.enabled) return;
    this.syncDisplays();
  };

  constructor(deps: HaloOverlayRuntimeDeps) {
    this.deps = deps;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isShortcutRegistered(): boolean {
    return this.shortcutRegistered;
  }

  get activeKillAccelerator(): string | null {
    return this.registeredAccelerator;
  }

  get activeWindowCount(): number {
    return this.windows.size;
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) {
      return;
    }
    this.enabled = enabled;
    if (enabled) {
      this.installIpcListeners();
      this.installScreenListeners();
      this.syncDisplays();
    } else {
      this.removeScreenListeners();
      this.removeIpcListeners();
      this.activeApprovals.clear();
      this.activeHudDisplayId = null;
      this.lastHudEvent = null;
      this.lastInkDisplayId = null;
      this.destroyAllOverlayWindows();
    }
  }

  setKillShortcutEnabled(enabled: boolean): void {
    if (enabled) {
      this.registerKillShortcut();
    } else {
      this.unregisterKillShortcut();
    }
  }

  pushEvent(rawEvent: HaloOverlayEvent | unknown): boolean {
    const event = validateHaloOverlayEvent(rawEvent);
    if (event === null || !this.enabled) {
      return false;
    }
    if (this.windows.size === 0) {
      this.syncDisplays();
    }
    if (this.windows.size === 0) {
      return false;
    }

    if (event.type === "hud.state") {
      if (!event.visible) {
        this.activeHudDisplayId = null;
        this.lastHudEvent = null;
        this.resetAllMouseIgnore();
        this.sendToAllOverlayWindows(event);
        return true;
      }
      this.lastHudEvent = event;
      const primaryEntry = this.resolveEntryForPoint(null);
      if (primaryEntry === null) {
        return false;
      }
      this.activeHudDisplayId = primaryEntry.display.id;
      for (const entry of this.windows.values()) {
        if (entry.display.id === primaryEntry.display.id) {
          this.sendToEntry(entry, event);
        } else {
          this.sendToEntry(entry, { type: "hud.state", visible: false, phase: "muted" });
        }
      }
      return true;
    }

    const point = extractEventPoint(event);
    if (event.type === "approval.hide") {
      this.activeApprovals.delete(event.id);
      this.resetAllMouseIgnore();
      this.sendToAllOverlayWindows(event);
      return true;
    }

    if (event.type === "ink.pause") {
      if (event.reason === "killed" || event.reason === "disarmed") {
        this.activeApprovals.clear();
        this.resetAllMouseIgnore();
      }
      this.sendToAllOverlayWindows(event);
      return true;
    }

    if (event.type === "shape.clear") {
      this.sendToAllOverlayWindows(event);
      return true;
    }

    if (event.type === "ink.update" && point === null) {
      if (event.state === "idle") {
        this.lastInkDisplayId = null;
      }
      this.sendToAllOverlayWindows(event);
      return true;
    }

    const targetEntry = this.resolveEntryForPoint(point);
    if (targetEntry === null) {
      return false;
    }

    if (event.type === "ink.update" || event.type === "ink.click") {
      if (this.lastInkDisplayId !== null && this.lastInkDisplayId !== targetEntry.display.id) {
        const previousEntry = this.windows.get(this.lastInkDisplayId);
        if (previousEntry !== undefined) {
          this.sendToEntry(previousEntry, { type: "ink.update", state: "idle" });
        }
      }
      this.lastInkDisplayId = targetEntry.display.id;
    }

    if (event.type === "approval.show") {
      // Clear any stale approval on other displays before showing on the target display.
      for (const [existingId, existingDisplayId] of this.activeApprovals.entries()) {
        if (existingDisplayId !== targetEntry.display.id) {
          const otherEntry = this.windows.get(existingDisplayId);
          if (otherEntry !== undefined) {
            this.sendToEntry(otherEntry, { type: "approval.hide", id: existingId });
            if (!otherEntry.window.isDestroyed()) {
              otherEntry.window.setIgnoreMouseEvents(true, { forward: true });
            }
          }
          this.activeApprovals.delete(existingId);
        }
      }
      this.activeApprovals.set(event.approval.id, targetEntry.display.id);
    }

    const localized = localizeOverlayEventForDisplay(event, targetEntry.display.bounds);
    this.sendToEntry(targetEntry, localized);
    return true;
  }

  clearOverlay(): void {
    const previousApprovalIds = [...this.activeApprovals.keys()];
    this.activeApprovals.clear();
    this.activeHudDisplayId = null;
    this.lastInkDisplayId = null;
    this.resetAllMouseIgnore();
    for (const id of previousApprovalIds) {
      this.sendToAllOverlayWindows({ type: "approval.hide", id });
    }
    this.sendToAllOverlayWindows({ type: "hud.state", visible: false, phase: "muted" });
    this.sendToAllOverlayWindows({ type: "shape.clear" });
    this.sendToAllOverlayWindows({ type: "ink.update", state: "idle" });
  }

  triggerEmergencyKill(): void {
    const previousApprovalIds = [...this.activeApprovals.keys()];
    this.activeApprovals.clear();
    this.activeHudDisplayId = null;
    this.lastInkDisplayId = null;
    this.resetAllMouseIgnore();
    for (const id of previousApprovalIds) {
      this.sendToAllOverlayWindows({ type: "approval.hide", id });
    }
    this.sendToAllOverlayWindows({ type: "hud.state", visible: false, phase: "muted" });
    this.sendToAllOverlayWindows({ type: "shape.clear" });
    this.sendToAllOverlayWindows({ type: "ink.pause", reason: "killed" });
    this.deps.onEmergencyKill?.();
    this.deps.broadcastToRenderers(HALO_EMERGENCY_KILL_CHANNEL);
  }

  dispose(): void {
    this.setEnabled(false);
    this.setKillShortcutEnabled(false);
    // Guarantee shortcut/listeners/windows are torn down even if already disabled.
    this.unregisterKillShortcut();
    this.removeScreenListeners();
    this.removeIpcListeners();
    this.destroyAllOverlayWindows();
  }

  private findTrustedEntry(event: HaloOverlayIpcEventLike): OverlayWindowEntry | null {
    for (const entry of this.windows.values()) {
      if (entry.window.isDestroyed()) continue;
      if (
        event.sender === entry.window.webContents &&
        event.senderFrame === entry.window.webContents.mainFrame
      ) {
        return entry;
      }
    }
    return null;
  }

  private displayHasActiveApproval(displayId: number): boolean {
    for (const assignedDisplayId of this.activeApprovals.values()) {
      if (assignedDisplayId === displayId) {
        return true;
      }
    }
    return false;
  }

  private resetAllMouseIgnore(): void {
    for (const entry of this.windows.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.setIgnoreMouseEvents(true, { forward: true });
      }
    }
  }

  private resolveEntryForPoint(point: HaloPoint | null): OverlayWindowEntry | null {
    const entries = [...this.windows.values()].filter((entry) => !entry.window.isDestroyed());
    if (entries.length === 0) return null;
    const primaryDisplay = this.safePrimaryDisplay() ?? entries[0]!.display;
    const displays = entries.map((entry) => entry.display);
    const chosen = findDisplayForPoint(point, displays, primaryDisplay);
    return this.windows.get(chosen.id) ?? entries[0] ?? null;
  }

  private safePrimaryDisplay(): HaloOverlayDisplay | null {
    try {
      return this.deps.screen.getPrimaryDisplay();
    } catch (cause) {
      this.deps.onWarning?.("HALO overlay could not read primary display", cause);
      return null;
    }
  }

  private safeAllDisplays(): readonly HaloOverlayDisplay[] {
    try {
      const displays = this.deps.screen.getAllDisplays();
      if (displays.length > 0) return displays;
    } catch (cause) {
      this.deps.onWarning?.("HALO overlay could not enumerate displays", cause);
    }
    const primary = this.safePrimaryDisplay();
    return primary ? [primary] : [];
  }

  private syncDisplays(): void {
    const displays = this.safeAllDisplays();
    const activeIds = new Set(displays.map((display) => display.id));

    for (const [displayId, entry] of this.windows.entries()) {
      if (!activeIds.has(displayId)) {
        this.windows.delete(displayId);
        if (!entry.window.isDestroyed()) {
          entry.window.destroy();
        }
      }
    }

    for (const display of displays) {
      const existing = this.windows.get(display.id);
      if (existing !== undefined && !existing.window.isDestroyed()) {
        existing.display = display;
        existing.window.setBounds(display.bounds, false);
        continue;
      }
      this.createOverlayWindowForDisplay(display);
    }

    if (
      this.lastHudEvent !== null &&
      this.lastHudEvent.type === "hud.state" &&
      this.lastHudEvent.visible
    ) {
      const primaryEntry = this.resolveEntryForPoint(null);
      if (primaryEntry !== null && primaryEntry.display.id !== this.activeHudDisplayId) {
        this.activeHudDisplayId = primaryEntry.display.id;
        for (const entry of this.windows.values()) {
          if (entry.display.id === primaryEntry.display.id) {
            this.sendToEntry(entry, this.lastHudEvent);
          } else {
            this.sendToEntry(entry, { type: "hud.state", visible: false, phase: "muted" });
          }
        }
      }
    }
  }

  private createOverlayWindowForDisplay(display: HaloOverlayDisplay): void {
    const window = this.deps.createBrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      roundedCorners: false,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      ...(this.deps.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    overlayWindowRegistry.add(window);
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      ...(this.deps.platform === "darwin" ? { skipTransformProcessType: true } : {}),
    });
    window.setContentProtection?.(true);
    window.setIgnoreMouseEvents(true, { forward: true });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());

    const entry: OverlayWindowEntry = {
      display,
      window,
      loaded: false,
      pendingEvents: [],
    };
    this.windows.set(display.id, entry);

    window.once("closed", () => {
      if (this.windows.get(display.id) === entry) {
        this.windows.delete(display.id);
      }
    });

    window.webContents.once("did-finish-load", () => {
      if (window.isDestroyed() || !this.enabled || this.windows.get(display.id) !== entry) {
        return;
      }
      entry.loaded = true;
      window.showInactive();
      while (entry.pendingEvents.length > 0) {
        const queued = entry.pendingEvents.shift();
        if (queued !== undefined && !window.isDestroyed()) {
          window.webContents.send(HALO_OVERLAY_EVENT_CHANNEL, queued);
        }
      }
    });

    const activeShortcut =
      this.registeredAccelerator ?? getHaloEmergencyKillCandidates(this.deps.platform)[0]!;
    const dataUrl = buildHaloOverlayDataUrl({
      platform: this.deps.platform,
      shortcutLabel: formatHaloKillShortcutLabel(activeShortcut, this.deps.platform),
    });
    void window.loadURL(dataUrl).catch((cause) => {
      this.deps.onWarning?.("HALO overlay failed to load renderer HTML", cause);
      if (!window.isDestroyed()) {
        window.destroy();
      }
    });
  }

  private sendToEntry(entry: OverlayWindowEntry, event: HaloOverlayEvent): void {
    if (entry.window.isDestroyed()) return;
    if (!entry.loaded) {
      entry.pendingEvents.push(event);
      return;
    }
    entry.window.webContents.send(HALO_OVERLAY_EVENT_CHANNEL, event);
  }

  private sendToAllOverlayWindows(event: HaloOverlayEvent): void {
    for (const entry of this.windows.values()) {
      this.sendToEntry(entry, event);
    }
  }

  private destroyAllOverlayWindows(): void {
    for (const entry of this.windows.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.setIgnoreMouseEvents(true, { forward: true });
        entry.window.destroy();
      }
    }
    this.windows.clear();
  }

  private installIpcListeners(): void {
    if (this.ipcInstalled) return;
    this.ipcInstalled = true;
    this.deps.ipcMain.on(HALO_OVERLAY_INTERACTIVE_CHANNEL, this.onInteractive);
    this.deps.ipcMain.on(HALO_OVERLAY_APPROVAL_DECISION_CHANNEL, this.onApprovalDecision);
    this.deps.ipcMain.on(HALO_OVERLAY_EMERGENCY_KILL_CHANNEL, this.onOverlayEmergencyKill);
    this.deps.ipcMain.on(HALO_OVERLAY_HUD_ACTION_CHANNEL, this.onHudAction);
  }

  private removeIpcListeners(): void {
    if (!this.ipcInstalled) return;
    this.ipcInstalled = false;
    this.deps.ipcMain.removeListener(HALO_OVERLAY_INTERACTIVE_CHANNEL, this.onInteractive);
    this.deps.ipcMain.removeListener(
      HALO_OVERLAY_APPROVAL_DECISION_CHANNEL,
      this.onApprovalDecision,
    );
    this.deps.ipcMain.removeListener(
      HALO_OVERLAY_EMERGENCY_KILL_CHANNEL,
      this.onOverlayEmergencyKill,
    );
    this.deps.ipcMain.removeListener(HALO_OVERLAY_HUD_ACTION_CHANNEL, this.onHudAction);
  }

  private installScreenListeners(): void {
    if (this.screenListenersInstalled) return;
    this.screenListenersInstalled = true;
    this.deps.screen.on?.("display-added", this.onDisplaysChanged);
    this.deps.screen.on?.("display-removed", this.onDisplaysChanged);
    this.deps.screen.on?.("display-metrics-changed", this.onDisplaysChanged);
  }

  private removeScreenListeners(): void {
    if (!this.screenListenersInstalled) return;
    this.screenListenersInstalled = false;
    this.deps.screen.removeListener?.("display-added", this.onDisplaysChanged);
    this.deps.screen.removeListener?.("display-removed", this.onDisplaysChanged);
    this.deps.screen.removeListener?.("display-metrics-changed", this.onDisplaysChanged);
  }

  private registerKillShortcut(): void {
    if (this.shortcutRegistered) return;
    const candidates = getHaloEmergencyKillCandidates(this.deps.platform);
    for (const candidate of candidates) {
      try {
        const ok = this.deps.globalShortcut.register(candidate, () => {
          this.triggerEmergencyKill();
        });
        if (ok) {
          this.shortcutRegistered = true;
          this.registeredAccelerator = candidate;
          return;
        }
      } catch (cause) {
        this.deps.onWarning?.(
          `Failed to register HALO emergency kill shortcut (${candidate})`,
          cause,
        );
      }
    }
    this.shortcutRegistered = false;
    this.registeredAccelerator = null;
    this.deps.onWarning?.(
      `HALO emergency kill shortcut could not be registered (tried: ${candidates.join(", ")})`,
    );
  }

  private unregisterKillShortcut(): void {
    if (!this.shortcutRegistered && this.registeredAccelerator === null) return;
    const registered = this.registeredAccelerator;
    this.shortcutRegistered = false;
    this.registeredAccelerator = null;
    if (registered === null) return;
    try {
      this.deps.globalShortcut.unregister(registered);
    } catch {
      // Already unregistered or app shutting down.
    }
  }
}
