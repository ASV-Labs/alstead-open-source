import type { HaloOverlayEvent, HaloPendingApproval } from "@alstead/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import * as DesktopHalo from "./DesktopHalo.ts";
import {
  clampApprovalCardPosition,
  findDisplayForPoint,
  HALO_EMERGENCY_KILL_ACCELERATOR,
  HaloOverlayController,
  isHaloOverlayWindow,
  localizeOverlayEventForDisplay,
  validateHaloApprovalDecision,
  validateHaloOverlayEvent,
  type HaloOverlayBrowserWindowLike,
  type HaloOverlayDisplay,
  type HaloOverlayIpcEventLike,
  type HaloOverlayRuntimeDeps,
} from "./HaloOverlay.ts";
import { buildHaloOverlayHtml } from "./haloOverlayHtml.ts";
import { HaloVoiceSynthesizer } from "./HaloVoiceSynthesizer.ts";

function makeApproval(overrides: Partial<HaloPendingApproval> = {}): HaloPendingApproval {
  return {
    id: "appr-1",
    threadId: "thread-1",
    toolName: "halo_click",
    actionKind: "click",
    summary: 'Click "Send" in Mail',
    reason: "External communication requires confirmation",
    guardCode: "confirm_send",
    app: "Mail",
    targetLabel: "Send",
    targetRole: "button",
    targetPoint: { x: 420, y: 260 },
    grantable: { app: "Mail", actionClass: "click" },
    createdAt: 1_000,
    expiresAt: 31_000,
    ...overrides,
  };
}

interface FakeOverlayWindow extends HaloOverlayBrowserWindowLike {
  readonly options: Electron.BrowserWindowConstructorOptions;
  readonly sentOverlayEvents: HaloOverlayEvent[];
  readonly mouseIgnoreCalls: Array<{
    readonly ignore: boolean;
    readonly forward?: boolean | undefined;
  }>;
  readonly alwaysOnTopCalls: Array<{ readonly flag: boolean; readonly level?: string | undefined }>;
  readonly workspaceCalls: Array<{
    readonly visible: boolean;
    readonly visibleOnFullScreen?: boolean | undefined;
    readonly skipTransformProcessType?: boolean | undefined;
  }>;
  readonly contentProtectionCalls: boolean[];
  showInactiveCount: number;
  destroyed: boolean;
  finishLoad(): void;
}

function createFakeWindow(options: Electron.BrowserWindowConstructorOptions): FakeOverlayWindow {
  let didFinishLoad: (() => void) | undefined;
  let closedListener: (() => void) | undefined;
  const mainFrame = { url: "data:text/html;charset=utf-8,halo" };
  const sentOverlayEvents: HaloOverlayEvent[] = [];
  const mouseIgnoreCalls: Array<{ ignore: boolean; forward?: boolean | undefined }> = [];
  const alwaysOnTopCalls: Array<{ flag: boolean; level?: string | undefined }> = [];
  const workspaceCalls: Array<{
    visible: boolean;
    visibleOnFullScreen?: boolean | undefined;
    skipTransformProcessType?: boolean | undefined;
  }> = [];
  const contentProtectionCalls: boolean[] = [];

  const win: FakeOverlayWindow = {
    options,
    sentOverlayEvents,
    mouseIgnoreCalls,
    alwaysOnTopCalls,
    workspaceCalls,
    contentProtectionCalls,
    showInactiveCount: 0,
    destroyed: false,
    webContents: {
      mainFrame,
      send: (channel, payload) => {
        if (channel === IpcChannels.HALO_OVERLAY_EVENT_CHANNEL) {
          sentOverlayEvents.push(payload as HaloOverlayEvent);
        }
      },
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      once: (event, listener) => {
        if (event === "did-finish-load") {
          didFinishLoad = listener;
        }
      },
    },
    isDestroyed: () => win.destroyed,
    destroy: () => {
      if (win.destroyed) return;
      win.destroyed = true;
      closedListener?.();
    },
    setBounds: vi.fn(),
    setAlwaysOnTop: (flag, level) => {
      alwaysOnTopCalls.push({ flag, level });
    },
    setVisibleOnAllWorkspaces: (visible, opts) => {
      workspaceCalls.push({
        visible,
        visibleOnFullScreen: opts?.visibleOnFullScreen,
        skipTransformProcessType: opts?.skipTransformProcessType,
      });
    },
    setContentProtection: (enable) => {
      contentProtectionCalls.push(enable);
    },
    setIgnoreMouseEvents: (ignore, opts) => {
      mouseIgnoreCalls.push({ ignore, forward: opts?.forward });
    },
    showInactive: () => {
      win.showInactiveCount += 1;
    },
    loadURL: () => Promise.resolve(),
    once: (event, listener) => {
      if (event === "closed") {
        closedListener = listener;
      }
    },
    finishLoad: () => {
      didFinishLoad?.();
    },
  };
  return win;
}

function createTestHarness(
  displays: readonly HaloOverlayDisplay[],
  platform: NodeJS.Platform = "darwin",
) {
  const createdWindows: FakeOverlayWindow[] = [];
  const ipcListeners = new Map<
    string,
    Set<(event: HaloOverlayIpcEventLike, ...args: unknown[]) => void>
  >();
  const shortcuts = new Map<string, () => void>();
  const broadcasts: Array<{ readonly channel: string; readonly args: readonly unknown[] }> = [];

  const deps: HaloOverlayRuntimeDeps = {
    platform,
    preloadPath: "/tmp/halo-overlay-preload.cjs",
    createBrowserWindow: (options) => {
      const win = createFakeWindow(options);
      createdWindows.push(win);
      return win;
    },
    screen: {
      getPrimaryDisplay: () => displays[0]!,
      getAllDisplays: () => displays,
      on: vi.fn(),
      removeListener: vi.fn(),
    },
    globalShortcut: {
      register: (accelerator, callback) => {
        shortcuts.set(accelerator, callback);
        return true;
      },
      unregister: (accelerator) => {
        shortcuts.delete(accelerator);
      },
    },
    ipcMain: {
      on: (channel, listener) => {
        let set = ipcListeners.get(channel);
        if (!set) {
          set = new Set();
          ipcListeners.set(channel, set);
        }
        set.add(listener);
      },
      removeListener: (channel, listener) => {
        ipcListeners.get(channel)?.delete(listener);
      },
    },
    broadcastToRenderers: (channel, ...args) => {
      broadcasts.push({ channel, args });
    },
  };

  const emitOverlayIpc = (channel: string, event: HaloOverlayIpcEventLike, ...args: unknown[]) => {
    for (const listener of ipcListeners.get(channel) ?? []) {
      listener(event, ...args);
    }
  };

  return {
    deps,
    createdWindows,
    shortcuts,
    broadcasts,
    emitOverlayIpc,
    ipcListeners,
  };
}

describe("HaloOverlay", () => {
  describe("validation helpers", () => {
    it("accepts valid overlay events and rejects malformed payloads", () => {
      const validEvents: readonly HaloOverlayEvent[] = [
        { type: "ink.update", state: "pointing", x: 100, y: 200, label: "Clicking Save" },
        { type: "ink.click", x: 50, y: 75, button: "left" },
        { type: "ink.pause", reason: "killed" },
        {
          type: "shape.add",
          shape: { id: "c1", kind: "circle", x: 10, y: 20, radius: 30, ttlMs: 2_000 },
        },
        {
          type: "shape.add",
          shape: {
            id: "a1",
            kind: "arrow",
            from: { x: 1, y: 2 },
            to: { x: 100, y: 200 },
            ttlMs: 2_000,
          },
        },
        {
          type: "shape.add",
          shape: {
            id: "r1",
            kind: "rect",
            rect: { x: 10, y: 20, w: 80, h: 40 },
            ttlMs: 2_000,
          },
        },
        {
          type: "shape.add",
          shape: { id: "t1", kind: "text", x: 15, y: 25, text: "Here", ttlMs: 1_500 },
        },
        {
          type: "shape.add",
          shape: {
            id: "s1",
            kind: "stroke",
            points: [
              { x: 0, y: 0 },
              { x: 12, y: 18 },
            ],
            ttlMs: 2_500,
          },
        },
        { type: "shape.clear" },
        { type: "approval.show", approval: makeApproval() },
        { type: "approval.hide", id: "appr-1" },
        {
          type: "hud.state",
          visible: true,
          phase: "speaking",
          level: 0.12,
          outputLevel: 0.64,
          transcript: "open calculator",
          detail: "Speaking…",
          receipt: "Opened Calculator · 112 ms · Local",
          muted: false,
        },
      ];

      for (const event of validEvents) {
        assert.deepStrictEqual(validateHaloOverlayEvent(event), event);
      }

      assert.isNull(validateHaloOverlayEvent(null));
      assert.isNull(validateHaloOverlayEvent({ type: "unknown" }));
      assert.isNull(validateHaloOverlayEvent({ type: "ink.update", state: "flying" }));
      assert.isNull(validateHaloOverlayEvent({ type: "approval.hide", id: "   " }));
      assert.isNull(validateHaloOverlayEvent({ type: "ink.click", x: 10, y: 20, button: "extra" }));
    });

    it("validates overlay approval decisions", () => {
      assert.deepStrictEqual(
        validateHaloApprovalDecision({
          id: "appr-1",
          decision: "allow",
          grantForConversation: true,
        }),
        { id: "appr-1", decision: "allow", grantForConversation: true },
      );
      assert.deepStrictEqual(validateHaloApprovalDecision({ id: "appr-2", decision: "deny" }), {
        id: "appr-2",
        decision: "deny",
      });
      assert.isNull(validateHaloApprovalDecision({ id: "", decision: "allow" }));
      assert.isNull(validateHaloApprovalDecision({ id: "appr-1", decision: "maybe" }));
      assert.isNull(validateHaloApprovalDecision("invalid"));
    });
  });

  describe("coordinate clamping and multi-display localization", () => {
    it("clamps the approval card cleanly inside screen bounds and flips near edges", () => {
      const viewport = { width: 1440, height: 900 };
      const card = { width: 344, height: 196 };

      // Normal interior point anchors bottom-right of point
      assert.deepStrictEqual(clampApprovalCardPosition({ x: 300, y: 200 }, viewport, card), {
        x: 318,
        y: 218,
      });

      // Near bottom-right corner flips left and above the point
      const nearCorner = clampApprovalCardPosition({ x: 1400, y: 860 }, viewport, card);
      assert.isAtMost(nearCorner.x + card.width, viewport.width - 16);
      assert.isAtMost(nearCorner.y + card.height, viewport.height - 16);
      assert.isAtLeast(nearCorner.x, 16);
      assert.isAtLeast(nearCorner.y, 16);

      // Far negative coordinates clamp to margin
      assert.deepStrictEqual(clampApprovalCardPosition({ x: -500, y: -300 }, viewport, card), {
        x: 16,
        y: 16,
      });

      // Null target point centers horizontally near the top
      assert.deepStrictEqual(clampApprovalCardPosition(null, viewport, card), {
        x: Math.round((1440 - 344) / 2),
        y: 40,
      });
    });

    it("resolves target displays and localizes global coordinates for secondary displays", () => {
      const primary: HaloOverlayDisplay = {
        id: 1,
        bounds: { x: 0, y: 0, width: 1512, height: 982 },
      };
      const leftMonitor: HaloOverlayDisplay = {
        id: 2,
        bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      };

      assert.strictEqual(
        findDisplayForPoint({ x: -500, y: 300 }, [primary, leftMonitor], primary).id,
        2,
      );
      assert.strictEqual(
        findDisplayForPoint({ x: 400, y: 300 }, [primary, leftMonitor], primary).id,
        1,
      );
      assert.strictEqual(findDisplayForPoint(null, [primary, leftMonitor], primary).id, 1);

      const localizedArrow = localizeOverlayEventForDisplay(
        {
          type: "shape.add",
          shape: {
            id: "arr-1",
            kind: "arrow",
            from: { x: -1800, y: 100 },
            to: { x: -1600, y: 250 },
            ttlMs: 3_000,
          },
        },
        leftMonitor.bounds,
      );
      assert.deepStrictEqual(localizedArrow, {
        type: "shape.add",
        shape: {
          id: "arr-1",
          kind: "arrow",
          from: { x: 120, y: 100 },
          to: { x: 320, y: 250 },
          ttlMs: 3_000,
        },
      });

      const localizedApproval = localizeOverlayEventForDisplay(
        {
          type: "approval.show",
          approval: makeApproval({ targetPoint: { x: -1000, y: 400 } }),
        },
        leftMonitor.bounds,
      );
      assert.strictEqual(localizedApproval.type, "approval.show");
      if (localizedApproval.type === "approval.show") {
        assert.deepStrictEqual(localizedApproval.approval.targetPoint, { x: 920, y: 400 });
      }
    });
  });

  describe("HaloOverlayController", () => {
    it("creates non-focusable transparent click-through windows, queues early events, and cleans up", () => {
      const display: HaloOverlayDisplay = {
        id: 10,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      };
      const harness = createTestHarness([display]);
      const controller = new HaloOverlayController(harness.deps);

      controller.setEnabled(true);
      assert.isTrue(controller.isEnabled);
      assert.isFalse(controller.isShortcutRegistered);
      assert.isFalse(harness.shortcuts.has(HALO_EMERGENCY_KILL_ACCELERATOR));
      assert.strictEqual(harness.createdWindows.length, 1);

      const win = harness.createdWindows[0]!;
      assert.strictEqual(win.options.focusable, false);
      assert.strictEqual(win.options.transparent, true);
      assert.strictEqual(win.options.frame, false);
      assert.strictEqual(win.options.hasShadow, false);
      assert.strictEqual(win.options.skipTaskbar, true);
      assert.strictEqual(win.options.alwaysOnTop, true);
      assert.strictEqual(win.options.webPreferences?.contextIsolation, true);
      assert.strictEqual(win.options.webPreferences?.sandbox, true);
      assert.strictEqual(win.options.webPreferences?.nodeIntegration, false);
      assert.isTrue(isHaloOverlayWindow(win as unknown as Electron.BrowserWindow));
      assert.deepStrictEqual(win.alwaysOnTopCalls, [{ flag: true, level: "screen-saver" }]);
      assert.deepStrictEqual(win.workspaceCalls, [
        { visible: true, visibleOnFullScreen: true, skipTransformProcessType: true },
      ]);
      assert.deepStrictEqual(win.contentProtectionCalls, [true]);
      assert.deepStrictEqual(win.mouseIgnoreCalls, [{ ignore: true, forward: true }]);

      // Event pushed before did-finish-load is queued and flushed on load
      assert.isTrue(
        controller.pushEvent({ type: "ink.update", state: "pointing", x: 200, y: 300 }),
      );
      assert.strictEqual(win.sentOverlayEvents.length, 0);
      assert.strictEqual(win.showInactiveCount, 0);

      win.finishLoad();
      assert.strictEqual(win.showInactiveCount, 1);
      assert.deepStrictEqual(win.sentOverlayEvents, [
        { type: "ink.update", state: "pointing", x: 200, y: 300 },
      ]);

      controller.setEnabled(false);
      assert.isFalse(controller.isEnabled);
      assert.isTrue(win.destroyed);
    });

    it("omits skipTransformProcessType on non-darwin while keeping content protection enabled", () => {
      const display: HaloOverlayDisplay = {
        id: 10,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      };
      const harness = createTestHarness([display], "win32");
      const controller = new HaloOverlayController(harness.deps);

      controller.setEnabled(true);
      const win = harness.createdWindows[0]!;
      assert.deepStrictEqual(win.workspaceCalls, [
        { visible: true, visibleOnFullScreen: true, skipTransformProcessType: undefined },
      ]);
      assert.deepStrictEqual(win.contentProtectionCalls, [true]);

      controller.dispose();
    });

    it("toggles mouse interactivity ONLY while an approval card is active and hovered, and forwards trusted decisions", () => {
      const display: HaloOverlayDisplay = {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      };
      const harness = createTestHarness([display]);
      const controller = new HaloOverlayController(harness.deps);

      controller.setEnabled(true);
      const win = harness.createdWindows[0]!;
      win.finishLoad();

      const trustedSender: HaloOverlayIpcEventLike = {
        sender: win.webContents,
        senderFrame: win.webContents.mainFrame,
      };
      const untrustedSender: HaloOverlayIpcEventLike = {
        sender: {},
        senderFrame: {},
      };

      // Without an active approval, even trusted interactive=true stays click-through
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, trustedSender, true);
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: true, forward: true });

      // Show approval -> hover enters -> interactive=true flips setIgnoreMouseEvents(false)
      controller.pushEvent({ type: "approval.show", approval: makeApproval({ id: "appr-42" }) });
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, untrustedSender, true);
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: true, forward: true });

      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, trustedSender, true);
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: false, forward: undefined });

      // Mouseleave flips back to click-through immediately
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, trustedSender, false);
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: true, forward: true });

      // Hover again, then click Allow in App -> forwards decision, hides card, resets click-through
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, trustedSender, true);
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: false, forward: undefined });

      // Untrusted approval decision is ignored
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_APPROVAL_DECISION_CHANNEL, untrustedSender, {
        id: "appr-42",
        decision: "allow",
      });
      assert.strictEqual(harness.broadcasts.length, 0);

      // Trusted approval decision is forwarded
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_APPROVAL_DECISION_CHANNEL, trustedSender, {
        id: "appr-42",
        decision: "allow",
        grantForConversation: true,
      });
      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: true, forward: true });
      assert.deepStrictEqual(harness.broadcasts, [
        {
          channel: IpcChannels.HALO_APPROVAL_DECISION_CHANNEL,
          args: [{ id: "appr-42", decision: "allow", grantForConversation: true }],
        },
      ]);
      assert.deepStrictEqual(win.sentOverlayEvents.at(-1), {
        type: "approval.hide",
        id: "appr-42",
      });

      controller.dispose();
    });

    it("decouples global emergency kill shortcut from overlay visibility and clears overlay when active", () => {
      const display: HaloOverlayDisplay = {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      };
      const harness = createTestHarness([display]);
      const controller = new HaloOverlayController(harness.deps);

      controller.setKillShortcutEnabled(true);
      assert.isTrue(controller.isShortcutRegistered);
      assert.isTrue(harness.shortcuts.has(HALO_EMERGENCY_KILL_ACCELERATOR));
      assert.isFalse(controller.isEnabled);

      // Firing kill shortcut works even with overlay visually disabled
      harness.shortcuts.get(HALO_EMERGENCY_KILL_ACCELERATOR)!();
      assert.deepStrictEqual(harness.broadcasts, [
        { channel: IpcChannels.HALO_EMERGENCY_KILL_CHANNEL, args: [] },
      ]);

      controller.setEnabled(true);
      const win = harness.createdWindows[0]!;
      win.finishLoad();

      controller.pushEvent({ type: "approval.show", approval: makeApproval({ id: "appr-kill" }) });
      const shortcutCb = harness.shortcuts.get(HALO_EMERGENCY_KILL_ACCELERATOR);
      assert.isDefined(shortcutCb);
      shortcutCb!();

      assert.deepStrictEqual(win.mouseIgnoreCalls.at(-1), { ignore: true, forward: true });
      assert.deepStrictEqual(win.sentOverlayEvents.slice(-4), [
        { type: "approval.hide", id: "appr-kill" },
        { type: "hud.state", visible: false, phase: "muted" },
        { type: "shape.clear" },
        { type: "ink.pause", reason: "killed" },
      ]);
      assert.deepStrictEqual(harness.broadcasts, [
        { channel: IpcChannels.HALO_EMERGENCY_KILL_CHANNEL, args: [] },
        { channel: IpcChannels.HALO_EMERGENCY_KILL_CHANNEL, args: [] },
      ]);

      // Hiding the overlay must NOT unregister the global kill shortcut
      controller.setEnabled(false);
      assert.isFalse(controller.isEnabled);
      assert.isTrue(controller.isShortcutRegistered);
      assert.isTrue(harness.shortcuts.has(HALO_EMERGENCY_KILL_ACCELERATOR));

      controller.dispose();
      assert.isFalse(controller.isShortcutRegistered);
      assert.isFalse(harness.shortcuts.has(HALO_EMERGENCY_KILL_ACCELERATOR));
    });
  });

  describe("DesktopHalo IPC registration & Effect lifecycle", () => {
    it.effect("registers sender-validated HALO_* IPC handlers and disposes on scope exit", () =>
      Effect.gen(function* () {
        const display: HaloOverlayDisplay = {
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
        };
        const harness = createTestHarness([display]);
        const controller = new HaloOverlayController(harness.deps);

        const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
        const ipcMain: DesktopIpc.DesktopIpcMain = {
          removeHandler: vi.fn((channel) => {
            handlers.delete(channel);
          }),
          handle: vi.fn((channel, listener) => {
            handlers.set(channel, listener);
          }),
          removeAllListeners: vi.fn(),
          on: vi.fn(),
        };

        const openedUrls: string[] = [];
        const helperCalls: string[] = [];
        const voiceSynthesizer = new HaloVoiceSynthesizer({ voiceDirs: [], useWorker: false });
        const cancelAllSpy = vi.spyOn(voiceSynthesizer, "cancelAll");

        const pathService = yield* Path.Path;
        const testLayer = Layer.mergeAll(
          DesktopIpc.layer(ipcMain, { isDevelopment: false }),
          DesktopHalo.make({
            controller,
            voiceSynthesizer,
            openExternalUrl: async (url) => {
              openedUrls.push(url);
            },
          }).pipe(
            Effect.map((service) => Layer.succeed(DesktopHalo.DesktopHalo, service)),
            Layer.unwrap,
          ),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                platform: "darwin",
                dirname: "/tmp/dist-electron",
                isPackaged: true,
                path: pathService,
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
              Layer.succeed(ElectronApp.ElectronApp, {
                on: () => Effect.void,
              } as unknown as ElectronApp.ElectronApp["Service"]),
              Layer.succeed(ElectronWindow.ElectronWindow, {
                focusedMainOrFirst: Effect.succeedNone,
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Layer.succeed(MacPermissions.MacPermissions, {
                showHelper: (permission) =>
                  Effect.sync(() => {
                    helperCalls.push(permission);
                  }),
              }),
            ),
          ),
        );

        const mainFrame = { url: "alstead://app/" };
        const trustedEvent: DesktopIpc.DesktopIpcInvokeEvent = {
          sender: { id: 1, mainFrame },
          senderFrame: mainFrame,
        };
        const evilFrame = { url: "https://evil.example.test/" };
        const untrustedEvent: DesktopIpc.DesktopIpcInvokeEvent = {
          sender: { id: 2, mainFrame: evilFrame },
          senderFrame: evilFrame,
        };

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* DesktopHalo.installDesktopHaloIpcHandlers();

            assert.isTrue(handlers.has(IpcChannels.HALO_SET_OVERLAY_ENABLED_CHANNEL));
            assert.isTrue(handlers.has(IpcChannels.HALO_SET_KILL_SHORTCUT_ENABLED_CHANNEL));
            assert.isTrue(handlers.has(IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL));
            assert.isTrue(handlers.has(IpcChannels.HALO_CLEAR_OVERLAY_CHANNEL));
            assert.isTrue(handlers.has(IpcChannels.HALO_OPEN_PERMISSION_SETTINGS_CHANNEL));

            // Untrusted sender is rejected by DesktopIpc
            const rejected = yield* Effect.promise(async () => {
              try {
                await handlers.get(IpcChannels.HALO_SET_OVERLAY_ENABLED_CHANNEL)!(
                  untrustedEvent,
                  true,
                );
                return null;
              } catch (error) {
                return error;
              }
            });
            assert.instanceOf(rejected, DesktopIpc.DesktopIpcUntrustedSenderError);
            assert.isFalse(controller.isEnabled);

            // Trusted sender enables kill shortcut independently of overlay visibility
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_SET_KILL_SHORTCUT_ENABLED_CHANNEL)!(trustedEvent, true),
            );
            assert.isTrue(controller.isShortcutRegistered);
            assert.isFalse(controller.isEnabled);

            // Trusted sender enables overlay, pushes event, clears, and opens permission settings
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_SET_OVERLAY_ENABLED_CHANNEL)!(trustedEvent, true),
            );
            assert.isTrue(controller.isEnabled);
            const win = harness.createdWindows[0]!;
            win.finishLoad();

            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL)!(trustedEvent, {
                type: "ink.click",
                x: 120,
                y: 240,
                button: "left",
              }),
            );
            assert.deepStrictEqual(win.sentOverlayEvents.at(-1), {
              type: "ink.click",
              x: 120,
              y: 240,
              button: "left",
            });

            // Direct Kokoro cancellation sentinel cancels voiceSynthesizer immediately and is NEVER forwarded to overlay HUD
            const sentCountBeforeCancel = win.sentOverlayEvents.length;
            cancelAllSpy.mockClear();
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL)!(trustedEvent, {
                type: "hud.state",
                visible: true,
                phase: "listening",
                detail: DesktopHalo.HALO_SPEECH_CANCEL_SENTINEL,
              }),
            );
            assert.strictEqual(cancelAllSpy.mock.calls.length, 1);
            assert.strictEqual(win.sentOverlayEvents.length, sentCountBeforeCancel);

            // Muting mic or user-mouse ink.pause MUST NOT cancel active Kokoro TTS playback
            cancelAllSpy.mockClear();
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL)!(trustedEvent, {
                type: "hud.state",
                visible: true,
                phase: "muted",
                muted: true,
              }),
            );
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL)!(trustedEvent, {
                type: "ink.pause",
                reason: "user_input",
              }),
            );
            assert.strictEqual(cancelAllSpy.mock.calls.length, 0);

            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_CLEAR_OVERLAY_CHANNEL)!(trustedEvent, undefined),
            );
            assert.deepStrictEqual(win.sentOverlayEvents.slice(-2), [
              { type: "shape.clear" },
              { type: "ink.update", state: "idle" },
            ]);

            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_OPEN_PERMISSION_SETTINGS_CHANNEL)!(
                trustedEvent,
                "accessibility",
              ),
            );
            yield* Effect.promise(async () =>
              handlers.get(IpcChannels.HALO_OPEN_PERMISSION_SETTINGS_CHANNEL)!(
                trustedEvent,
                "input-monitoring",
              ),
            );
            assert.deepStrictEqual(openedUrls, [
              MAC_PERMISSION_SETTINGS_URLS.accessibility,
              MAC_PERMISSION_SETTINGS_URLS["input-monitoring"],
            ]);
            assert.deepStrictEqual(helperCalls, ["accessibility", "input-monitoring"]);
          }).pipe(Effect.provide(testLayer)),
        );

        // Finalizer cleaned up the overlay window and global shortcut on scope close
        assert.isFalse(controller.isEnabled);
        assert.isFalse(controller.isShortcutRegistered);
        assert.isFalse(harness.shortcuts.has(HALO_EMERGENCY_KILL_ACCELERATOR));
      }).pipe(Effect.provide(Path.layer)),
    );
  });

  describe("overlay HTML generator", () => {
    it("produces self-contained CSP-restricted HTML with platform shortcut hint", () => {
      const macHtml = buildHaloOverlayHtml({ platform: "darwin" });
      assert.include(macHtml, "default-src 'none'");
      assert.include(macHtml, "window.haloOverlay");
      assert.include(macHtml, "Allow Once");
      assert.include(macHtml, "Allow in App");
      assert.include(macHtml, "Deny");
      assert.include(macHtml, "⌘ Shift Esc");
      assert.include(macHtml, 'id="voice-hud"');
      assert.include(macHtml, 'id="vh-receipt"');
      assert.include(macHtml, 'id="vh-meter-in"');
      assert.include(macHtml, 'id="vh-meter-out"');
      assert.include(macHtml, "sendHudAction");

      const winHtml = buildHaloOverlayHtml({ platform: "win32" });
      assert.include(winHtml, "Ctrl+Alt+Esc");

      const fallbackHtml = buildHaloOverlayHtml({
        platform: "darwin",
        shortcutLabel: "⌃ ⌥ Esc",
      });
      assert.include(fallbackHtml, "⌃ ⌥ Esc");
    });

    it("falls back to alternate global kill accelerator when primary is taken and notifies onEmergencyKill", () => {
      const display: HaloOverlayDisplay = {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
      };
      const harness = createTestHarness([display]);
      const killedSpy = vi.fn();
      const origRegister = harness.deps.globalShortcut.register;
      harness.deps.globalShortcut.register = (acc, cb) => {
        if (acc === "CommandOrControl+Shift+Escape") return false;
        return origRegister(acc, cb);
      };
      const controller = new HaloOverlayController({
        ...harness.deps,
        onEmergencyKill: killedSpy,
      });

      controller.setKillShortcutEnabled(true);
      assert.isTrue(controller.isShortcutRegistered);
      assert.strictEqual(controller.activeKillAccelerator, "Control+Alt+Escape");

      harness.shortcuts.get("Control+Alt+Escape")!();
      assert.strictEqual(killedSpy.mock.calls.length, 1);
      assert.deepStrictEqual(harness.broadcasts, [
        { channel: IpcChannels.HALO_EMERGENCY_KILL_CHANNEL, args: [] },
      ]);

      controller.dispose();
      assert.isFalse(controller.isShortcutRegistered);
      assert.isNull(controller.activeKillAccelerator);
    });

    it("routes hud.state to primary display, enables hover interactivity, and forwards HUD actions", () => {
      const harness = createTestHarness([
        { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
      ]);
      const controller = new HaloOverlayController(harness.deps);
      controller.setEnabled(true);
      const win = harness.createdWindows[0]!;
      win.finishLoad();

      assert.isTrue(
        controller.pushEvent({
          type: "hud.state",
          visible: true,
          phase: "listening",
          level: 0.35,
          detail: "Listening — just speak",
          muted: false,
        }),
      );
      assert.deepStrictEqual(win.sentOverlayEvents.at(-1), {
        type: "hud.state",
        visible: true,
        phase: "listening",
        level: 0.35,
        detail: "Listening — just speak",
        muted: false,
      });

      const trustedEvent = {
        sender: win.webContents,
        senderFrame: win.webContents.mainFrame,
      };
      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_INTERACTIVE_CHANNEL, trustedEvent, true);
      assert.strictEqual(win.mouseIgnoreCalls.at(-1)?.ignore, false);

      harness.emitOverlayIpc(IpcChannels.HALO_OVERLAY_HUD_ACTION_CHANNEL, trustedEvent, {
        action: "toggle-mute",
      });
      assert.deepStrictEqual(harness.broadcasts.at(-1), {
        channel: IpcChannels.HALO_HUD_ACTION_CHANNEL,
        args: [{ action: "toggle-mute" }],
      });

      controller.dispose();
    });
  });
});
