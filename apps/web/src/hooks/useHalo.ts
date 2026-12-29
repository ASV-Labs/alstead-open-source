import {
  DEFAULT_HALO_SETTINGS,
  HALO_WS_METHODS,
  type DesktopHaloApprovalDecisionEvent,
  type EnvironmentId,
  type HaloDeleteWorkflowInput,
  type HaloKillInput,
  type HaloKillResult,
  type HaloLocalProcedureInput,
  type HaloLocalProcedureResult,
  type HaloRequestPermissionInput,
  type HaloResolveApprovalInput,
  type HaloSaveWorkflowInput,
  type HaloStateSnapshot,
  type HaloTestLocateResult,
  type HaloTestScreenshotResult,
  type HaloUpdateSettingsInput,
} from "@alstead/contracts";
import { subscribe as subscribeEnvironmentRpc } from "@alstead/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@alstead/client-runtime/state/runtime";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { EnvironmentSupervisor } from "@alstead/client-runtime/connection";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";

const DOUBLE_ESCAPE_WINDOW_MS = 450;
const HALO_SUBSCRIPTION_RETRY_DELAY = "500 millis";

const voiceEmergencyStopListeners = new Set<() => void>();

export function registerHaloVoiceEmergencyStop(listener: () => void): () => void {
  voiceEmergencyStopListeners.add(listener);
  return () => {
    voiceEmergencyStopListeners.delete(listener);
  };
}

export function triggerHaloVoiceEmergencyStop(): void {
  for (const listener of voiceEmergencyStopListeners) {
    try {
      listener();
    } catch {
      // Never block remaining stop listeners or the kill RPC.
    }
  }
}

export function isHaloDirectStopKeyEvent(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  isMac: boolean,
): boolean {
  if (event.key !== "Escape") return false;
  if (isMac) {
    return event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey;
  }
  return event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey;
}

export type HaloPermissionSettingsTarget =
  | "screen-recording"
  | "accessibility"
  | "input-monitoring"
  | "full-disk-access";

export const DEFAULT_HALO_STATE: HaloStateSnapshot = {
  supported: false,
  platform: "unknown",
  helperAvailable: false,
  helperPath: null,
  focusHelperReady: false,
  backgroundHelperReady: false,
  armed: false,
  status: "disarmed",
  lastError: null,
  permissions: {
    accessibility: false,
    screenRecording: false,
    inputMonitoring: false,
    fullDiskAccess: false,
    checkedAt: null,
  },
  settings: DEFAULT_HALO_SETTINGS,
  lease: null,
  pendingApprovals: [],
  activeGrants: [],
  recentEvents: [],
  workflows: [],
  budget: {
    sessionActions: 0,
    maxActionsPerSession: DEFAULT_HALO_SETTINGS.maxActionsPerSession,
    consecutiveErrors: 0,
    maxConsecutiveErrors: DEFAULT_HALO_SETTINGS.maxConsecutiveErrors,
    breakerTripped: false,
  },
  grounder: {
    mode: DEFAULT_HALO_SETTINGS.grounderMode,
    available: false,
    resolvedServerId: null,
    resolvedServerName: null,
    resolvedModel: null,
    resolvedProfile: DEFAULT_HALO_SETTINGS.grounderProfile,
    memoryWarning: null,
    lastStrategy: null,
    lastLatencyMs: null,
    lastError: null,
  },
  actionCount: 0,
};

export interface HaloStoreState {
  readonly environmentId: EnvironmentId | null;
  readonly snapshot: HaloStateSnapshot;
  readonly hydrated: boolean;
}

const INITIAL_STORE_STATE: HaloStoreState = {
  environmentId: null,
  snapshot: DEFAULT_HALO_STATE,
  hydrated: false,
};

let currentHaloStoreState: HaloStoreState = INITIAL_STORE_STATE;
const haloStoreListeners = new Set<() => void>();

function notifyHaloStoreListeners(): void {
  for (const listener of haloStoreListeners) {
    listener();
  }
}

function setHaloStoreSnapshot(environmentId: EnvironmentId, snapshot: HaloStateSnapshot): void {
  currentHaloStoreState = {
    environmentId,
    snapshot,
    hydrated: true,
  };
  notifyHaloStoreListeners();
}

function resetHaloStoreForEnvironment(environmentId: EnvironmentId | null): void {
  if (currentHaloStoreState.environmentId === environmentId) {
    return;
  }
  currentHaloStoreState = {
    environmentId,
    snapshot: DEFAULT_HALO_STATE,
    hydrated: false,
  };
  notifyHaloStoreListeners();
}

function subscribeHaloStore(listener: () => void): () => void {
  haloStoreListeners.add(listener);
  return () => {
    haloStoreListeners.delete(listener);
  };
}

function getHaloStoreSnapshot(): HaloStoreState {
  return currentHaloStoreState;
}

// ── RPC Commands & Durable Streams ─────────────────────────────────────────

export const haloGetStateCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:get-state",
  tag: HALO_WS_METHODS.haloGetState,
});

export const haloSetArmedCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:set-armed",
  tag: HALO_WS_METHODS.haloSetArmed,
});

export const haloKillCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:kill",
  tag: HALO_WS_METHODS.haloKill,
});

export const haloUpdateSettingsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:update-settings",
  tag: HALO_WS_METHODS.haloUpdateSettings,
});

export const haloCheckPermissionsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:check-permissions",
  tag: HALO_WS_METHODS.haloCheckPermissions,
});

export const haloRequestPermissionCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:request-permission",
  tag: HALO_WS_METHODS.haloRequestPermission,
});

export const haloRestartHelpersCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:restart-helpers",
  tag: HALO_WS_METHODS.haloRestartHelpers,
});

export const haloResolveApprovalCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:resolve-approval",
  tag: HALO_WS_METHODS.haloResolveApproval,
});

export const haloRevokeGrantCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:revoke-grant",
  tag: HALO_WS_METHODS.haloRevokeGrant,
});

export const haloClearAnnotationsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:clear-annotations",
  tag: HALO_WS_METHODS.haloClearAnnotations,
});

export const haloTestScreenshotCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:test-screenshot",
  tag: HALO_WS_METHODS.haloTestScreenshot,
});

export const haloTestLocateCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:test-locate",
  tag: HALO_WS_METHODS.haloTestLocate,
});

export const haloLiveContextCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:live-context",
  tag: HALO_WS_METHODS.haloLiveContext,
});

export const haloRunLocalProcedureCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:run-local-procedure",
  tag: HALO_WS_METHODS.haloRunLocalProcedure,
});

export const haloSaveWorkflowCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:save-workflow",
  tag: HALO_WS_METHODS.haloSaveWorkflow,
});

export const haloDeleteWorkflowCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "halo:delete-workflow",
  tag: HALO_WS_METHODS.haloDeleteWorkflow,
});

const haloStateSubscriptionAtom = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "halo:subscribe-state",
  idleTtlMs: 30_000,
  subscribe: (_input: Record<string, never>) =>
    Stream.unwrap(
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.map((supervisor) =>
          subscribeEnvironmentRpc(
            HALO_WS_METHODS.haloSubscribeState,
            {},
            {
              onExpectedFailure: (cause) =>
                Effect.logWarning("HALO state subscription failed; retrying.", {
                  cause: Cause.pretty(cause),
                  environmentId: supervisor.target.environmentId,
                }),
              retryExpectedFailureAfter: HALO_SUBSCRIPTION_RETRY_DELAY,
            },
          ).pipe(
            Stream.tap((snapshot) =>
              Effect.sync(() => {
                setHaloStoreSnapshot(supervisor.target.environmentId, snapshot);
              }),
            ),
          ),
        ),
      ),
    ),
});

const haloOverlaySubscriptionAtom = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "halo:subscribe-overlay",
  idleTtlMs: 0,
  subscribe: (_input: Record<string, never>) =>
    subscribeEnvironmentRpc(
      HALO_WS_METHODS.haloSubscribeOverlay,
      {},
      {
        onExpectedFailure: (cause) =>
          Effect.logWarning("HALO overlay subscription failed; retrying.", {
            cause: Cause.pretty(cause),
          }),
        retryExpectedFailureAfter: HALO_SUBSCRIPTION_RETRY_DELAY,
      },
    ).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          void window.desktopBridge?.halo?.pushOverlayEvent(event).catch(() => undefined);
        }),
      ),
    ),
});

// ── Singleton Bridge Election ──────────────────────────────────────────────

const bridgeOwners = new Set<symbol>();
const bridgeOwnerListeners = new Set<() => void>();

function notifyBridgeOwnerListeners(): void {
  for (const listener of bridgeOwnerListeners) {
    listener();
  }
}

function getActiveBridgeLeader(): symbol | null {
  for (const owner of bridgeOwners) {
    return owner;
  }
  return null;
}

function useIsBridgeLeader(): boolean {
  const [token] = useState(() => Symbol("halo-bridge-owner"));

  useEffect(() => {
    bridgeOwners.add(token);
    notifyBridgeOwnerListeners();
    return () => {
      bridgeOwners.delete(token);
      notifyBridgeOwnerListeners();
    };
  }, [token]);

  const leader = useSyncExternalStore(
    (listener) => {
      bridgeOwnerListeners.add(listener);
      return () => {
        bridgeOwnerListeners.delete(listener);
      };
    },
    getActiveBridgeLeader,
    () => null,
  );

  return leader === token;
}

export function isHaloKillableStatus(snapshot: HaloStateSnapshot): boolean {
  return (
    snapshot.armed ||
    snapshot.status === "armed" ||
    snapshot.status === "acting" ||
    snapshot.status === "awaiting_approval"
  );
}

// ── Hooks ──────────────────────────────────────────────────────────────────

/**
 * Lightweight reactive reader for the shared HALO state snapshot.
 * Safe to call in sidebar chrome and badges without triggering extra subscriptions.
 */
export function useHaloState(): HaloStateSnapshot {
  return useSyncExternalStore(
    subscribeHaloStore,
    () => getHaloStoreSnapshot().snapshot,
    () => DEFAULT_HALO_STATE,
  );
}

/**
 * Global singleton bridge mounted at the app shell / sidebar chrome level:
 * - Hydrates `halo.getState` and maintains the `halo.subscribeState` WS stream.
 * - Forwards `halo.subscribeOverlay` events to `window.desktopBridge?.halo`
 *   while `state.armed && state.settings.overlayEnabled`.
 * - Wires Electron `onEmergencyKill` and `onOverlayApprovalDecision` callbacks.
 * - Attaches a global double-Escape kill switch inside the Workshop window.
 */
export function useHaloBridge(): boolean {
  const isLeader = useIsBridgeLeader();
  const registry = useContext(RegistryContext);
  const environmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const isConnected = environment?.connection.phase === "connected";
  const store = useSyncExternalStore(
    subscribeHaloStore,
    getHaloStoreSnapshot,
    () => INITIAL_STORE_STATE,
  );

  // Keep store scoped to active primary environment.
  useEffect(() => {
    if (!isLeader) return;
    resetHaloStoreForEnvironment(environmentId);
  }, [environmentId, isLeader]);

  // Mount durable state subscription and hydrate initial snapshot on connect.
  useEffect(() => {
    if (!isLeader || environmentId === null) return;

    const unmountState = registry.mount(haloStateSubscriptionAtom({ environmentId, input: {} }));

    let cancelled = false;
    if (isConnected) {
      void runAtomCommand(
        registry,
        haloGetStateCommand,
        { environmentId, input: {} },
        { reportFailure: false, reportDefect: false },
      ).then((result) => {
        if (!cancelled && result._tag === "Success") {
          setHaloStoreSnapshot(environmentId, result.value);
        }
      });
    }

    return () => {
      cancelled = true;
      unmountState();
    };
  }, [environmentId, isConnected, isLeader, registry]);

  // Keep the global desktop emergency kill shortcut active whenever HALO is armed,
  // independently of whether the click-through overlay itself is enabled.
  const killShortcutShouldBeActive = isLeader && environmentId !== null && store.snapshot.armed;

  useEffect(() => {
    if (!isLeader) return;
    const desktopHalo = typeof window !== "undefined" ? window.desktopBridge?.halo : undefined;
    if (!desktopHalo?.setKillShortcutEnabled) return;

    void desktopHalo.setKillShortcutEnabled(killShortcutShouldBeActive).catch(() => undefined);

    if (!killShortcutShouldBeActive) {
      return;
    }

    return () => {
      void desktopHalo.setKillShortcutEnabled(false).catch(() => undefined);
    };
  }, [isLeader, killShortcutShouldBeActive]);

  // Sync Electron overlay visibility & stream events when armed + overlayEnabled.
  const overlayShouldBeActive =
    isLeader &&
    environmentId !== null &&
    store.snapshot.armed &&
    store.snapshot.settings.overlayEnabled;

  useEffect(() => {
    if (!isLeader) return;
    const desktopHalo = typeof window !== "undefined" ? window.desktopBridge?.halo : undefined;
    if (!desktopHalo) return;

    void desktopHalo.setOverlayEnabled(overlayShouldBeActive).catch(() => undefined);

    if (!overlayShouldBeActive || environmentId === null) {
      return;
    }

    const unmountOverlay = registry.mount(
      haloOverlaySubscriptionAtom({ environmentId, input: {} }),
    );

    return () => {
      unmountOverlay();
      void desktopHalo.setOverlayEnabled(false).catch(() => undefined);
    };
  }, [environmentId, isLeader, overlayShouldBeActive, registry]);

  // Wire desktop emergency kill shortcut + overlay approval HUD decisions.
  useEffect(() => {
    if (!isLeader || environmentId === null) return;
    const desktopHalo = typeof window !== "undefined" ? window.desktopBridge?.halo : undefined;
    if (!desktopHalo) return;

    const unsubscribeKill = desktopHalo.onEmergencyKill(() => {
      triggerHaloVoiceEmergencyStop();
      void runAtomCommand(
        registry,
        haloKillCommand,
        {
          environmentId,
          input: { disarm: true, reason: "emergency_shortcut" },
        },
        { reportFailure: false, reportDefect: false },
      ).then((result) => {
        if (result._tag === "Success") {
          setHaloStoreSnapshot(environmentId, result.value.state);
        }
      });
    });

    const unsubscribeApproval = desktopHalo.onOverlayApprovalDecision(
      (event: DesktopHaloApprovalDecisionEvent) => {
        void runAtomCommand(
          registry,
          haloResolveApprovalCommand,
          {
            environmentId,
            input: {
              id: event.id,
              decision: event.decision,
              ...(event.grantForConversation !== undefined
                ? { grantForConversation: event.grantForConversation }
                : {}),
            },
          },
          { reportFailure: false, reportDefect: false },
        ).then((result) => {
          if (result._tag === "Success") {
            setHaloStoreSnapshot(environmentId, result.value);
          }
        });
      },
    );

    return () => {
      unsubscribeKill();
      unsubscribeApproval();
    };
  }, [environmentId, isLeader, registry]);

  // Global emergency stop shortcuts inside the Workshop window (direct chord + double-Escape).
  useEffect(() => {
    if (!isLeader || environmentId === null || typeof window === "undefined") return;

    const isMac =
      typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform ?? "");
    let lastEscapeMs = 0;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.repeat) {
        return;
      }

      const snapshot = getHaloStoreSnapshot().snapshot;
      if (!isHaloKillableStatus(snapshot)) {
        lastEscapeMs = 0;
        return;
      }

      if (isHaloDirectStopKeyEvent(event, isMac)) {
        lastEscapeMs = 0;
        event.preventDefault();
        triggerHaloVoiceEmergencyStop();
        void runAtomCommand(
          registry,
          haloKillCommand,
          {
            environmentId,
            input: { disarm: true, reason: "emergency_shortcut" },
          },
          { reportFailure: false, reportDefect: false },
        ).then((result) => {
          if (result._tag === "Success") {
            setHaloStoreSnapshot(environmentId, result.value.state);
          }
        });
        return;
      }

      const now = Date.now();
      if (lastEscapeMs > 0 && now - lastEscapeMs <= DOUBLE_ESCAPE_WINDOW_MS) {
        lastEscapeMs = 0;
        event.preventDefault();
        triggerHaloVoiceEmergencyStop();
        void runAtomCommand(
          registry,
          haloKillCommand,
          {
            environmentId,
            input: { disarm: true, reason: "double_escape" },
          },
          { reportFailure: false, reportDefect: false },
        ).then((result) => {
          if (result._tag === "Success") {
            setHaloStoreSnapshot(environmentId, result.value.state);
          }
        });
      } else {
        lastEscapeMs = now;
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [environmentId, isLeader, registry]);

  return isLeader;
}

export type HaloQuickToggleOutcome = "armed" | "disarmed" | "needs_setup";

/**
 * 1-click Skydive-style activation toggle for the bottom-row HALO icon:
 * - When already armed, immediately disarms & stops HALO
 * - When disarmed and macOS permissions are granted, immediately arms HALO
 *   (which starts live hands-free voice listening and the floating desktop HUD).
 * - When permissions are missing or unsupported, signals `"needs_setup"` so the
 *   caller can route to `/halo` for one-time permission onboarding.
 */
export function useHaloQuickToggle(): () => Promise<HaloQuickToggleOutcome> {
  const registry = useContext(RegistryContext);
  const environmentId = usePrimaryEnvironmentId();
  const inFlightRef = useRef<Promise<HaloQuickToggleOutcome> | null>(null);

  return useCallback((): Promise<HaloQuickToggleOutcome> => {
    if (inFlightRef.current) {
      return inFlightRef.current;
    }
    const run = (async (): Promise<HaloQuickToggleOutcome> => {
      if (environmentId === null) {
        return "needs_setup";
      }
      const current = getHaloStoreSnapshot().snapshot;
      if (current.armed) {
        const killResult = await runAtomCommand(
          registry,
          haloKillCommand,
          { environmentId, input: { disarm: true, reason: "sidebar_toggle" } },
          { reportFailure: false, reportDefect: false },
        );
        if (killResult._tag === "Success") {
          setHaloStoreSnapshot(environmentId, killResult.value.state);
        }
        return "disarmed";
      }

      // Refresh live macOS permissions before arming so newly granted rights work immediately.
      let latest = current;
      const permResult = await runAtomCommand(
        registry,
        haloCheckPermissionsCommand,
        { environmentId, input: {} },
        { reportFailure: false, reportDefect: false },
      );
      if (permResult._tag === "Success") {
        latest = permResult.value;
        setHaloStoreSnapshot(environmentId, latest);
      }

      if (
        !latest.supported ||
        !latest.helperAvailable ||
        !latest.permissions.accessibility ||
        !latest.permissions.screenRecording
      ) {
        return "needs_setup";
      }

      const armResult = await runAtomCommand(
        registry,
        haloSetArmedCommand,
        { environmentId, input: { armed: true } },
        { reportFailure: false, reportDefect: false },
      );
      if (armResult._tag === "Success") {
        setHaloStoreSnapshot(environmentId, armResult.value);
        return armResult.value.armed ? "armed" : "needs_setup";
      }
      return "needs_setup";
    })();
    inFlightRef.current = run;
    void run.finally(() => {
      if (inFlightRef.current === run) {
        inFlightRef.current = null;
      }
    });
    return run;
  }, [environmentId, registry]);
}

export interface HaloController {
  readonly state: HaloStateSnapshot;
  readonly connected: boolean;
  readonly hydrated: boolean;
  readonly busyAction: string | null;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly setArmed: (armed: boolean) => Promise<HaloStateSnapshot | null>;
  readonly kill: (input?: HaloKillInput) => Promise<HaloKillResult | null>;
  readonly updateSettings: (patch: HaloUpdateSettingsInput) => Promise<HaloStateSnapshot | null>;
  readonly checkPermissions: () => Promise<HaloStateSnapshot | null>;
  readonly requestPermission: (
    which: HaloRequestPermissionInput["which"],
  ) => Promise<HaloStateSnapshot | null>;
  readonly restartHelpers: () => Promise<HaloStateSnapshot | null>;
  readonly resolveApproval: (input: HaloResolveApprovalInput) => Promise<HaloStateSnapshot | null>;
  readonly revokeGrant: (key: string) => Promise<HaloStateSnapshot | null>;
  readonly clearAnnotations: () => Promise<HaloStateSnapshot | null>;
  readonly testScreenshot: (input?: {
    readonly quick?: boolean;
    readonly ruler?: boolean;
  }) => Promise<HaloTestScreenshotResult | null>;
  readonly testLocate: (target: string) => Promise<HaloTestLocateResult | null>;
  readonly runLocalProcedure: (
    input: HaloLocalProcedureInput,
  ) => Promise<HaloLocalProcedureResult | null>;
  readonly saveWorkflow: (input: HaloSaveWorkflowInput) => Promise<HaloStateSnapshot | null>;
  readonly deleteWorkflow: (input: HaloDeleteWorkflowInput) => Promise<HaloStateSnapshot | null>;
  readonly openPermissionSettings: (permission: HaloPermissionSettingsTarget) => Promise<void>;
}

function extractFailureMessage(
  result: { readonly _tag: "Failure"; readonly cause: unknown },
  fallback: string,
): string {
  if (isAtomCommandInterrupted(result as never)) {
    return "Request was interrupted.";
  }
  const error = squashAtomCommandFailure(result as never);
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string" &&
    (error as { message: string }).message.trim().length > 0
  ) {
    return (error as { message: string }).message;
  }
  return fallback;
}

/**
 * Full reactive HALO hook for the Control Center (`/halo`), exposing live
 * server state plus typed RPC actions and desktop bridge helpers.
 */
export function useHalo(): HaloController {
  const registry = useContext(RegistryContext);
  const environmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const connected = environmentId !== null && environment?.connection.phase === "connected";
  const store = useSyncExternalStore(
    subscribeHaloStore,
    getHaloStoreSnapshot,
    () => INITIAL_STORE_STATE,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Ensure initial hydration even if opened directly before bridge ran.
  useEffect(() => {
    if (environmentId === null || !connected || store.hydrated) return;
    let cancelled = false;
    void runAtomCommand(
      registry,
      haloGetStateCommand,
      { environmentId, input: {} },
      { reportFailure: false, reportDefect: false },
    ).then((result) => {
      if (!cancelled && result._tag === "Success") {
        setHaloStoreSnapshot(environmentId, result.value);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [connected, environmentId, registry, store.hydrated]);

  const runAction = useCallback(
    async <T>(
      actionName: string,
      fallbackError: string,
      execute: (
        envId: EnvironmentId,
      ) => Promise<
        | { readonly _tag: "Success"; readonly value: T }
        | { readonly _tag: "Failure"; readonly cause: unknown }
      >,
      onSnapshot?: (value: T) => HaloStateSnapshot | null,
    ): Promise<T | null> => {
      if (environmentId === null) {
        setError("No connected host environment is available.");
        return null;
      }
      setBusyAction(actionName);
      setError(null);
      try {
        const result = await execute(environmentId);
        if (result._tag === "Success") {
          const nextSnapshot = onSnapshot?.(result.value);
          if (nextSnapshot) {
            setHaloStoreSnapshot(environmentId, nextSnapshot);
          }
          return result.value;
        }
        setError(extractFailureMessage(result, fallbackError));
        return null;
      } catch (err) {
        setError(err instanceof Error && err.message.trim() ? err.message : fallbackError);
        return null;
      } finally {
        setBusyAction((current) => (current === actionName ? null : current));
      }
    },
    [environmentId],
  );

  const setArmed = useCallback(
    (armed: boolean) =>
      runAction(
        "setArmed",
        armed ? "Could not arm HALO" : "Could not disarm HALO",
        (envId) =>
          runAtomCommand(
            registry,
            haloSetArmedCommand,
            { environmentId: envId, input: { armed } },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const kill = useCallback(
    (input: HaloKillInput = {}) =>
      runAction(
        "kill",
        "Could not trigger emergency stop.",
        (envId) =>
          runAtomCommand(
            registry,
            haloKillCommand,
            { environmentId: envId, input },
            { reportFailure: false },
          ),
        (result) => result.state,
      ),
    [registry, runAction],
  );

  const updateSettings = useCallback(
    (patch: HaloUpdateSettingsInput) =>
      runAction(
        "updateSettings",
        "Could not update HALO settings.",
        (envId) =>
          runAtomCommand(
            registry,
            haloUpdateSettingsCommand,
            { environmentId: envId, input: patch },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const checkPermissions = useCallback(
    () =>
      runAction(
        "checkPermissions",
        "Could not check macOS permissions.",
        (envId) =>
          runAtomCommand(
            registry,
            haloCheckPermissionsCommand,
            { environmentId: envId, input: {} },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const requestPermission = useCallback(
    (which: HaloRequestPermissionInput["which"]) =>
      runAction(
        `requestPermission:${which}`,
        "Could not request macOS permission.",
        (envId) =>
          runAtomCommand(
            registry,
            haloRequestPermissionCommand,
            { environmentId: envId, input: { which } },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const restartHelpers = useCallback(
    () =>
      runAction(
        "restartHelpers",
        "Could not restart HALO native helpers.",
        (envId) =>
          runAtomCommand(
            registry,
            haloRestartHelpersCommand,
            { environmentId: envId, input: {} },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const resolveApproval = useCallback(
    (input: HaloResolveApprovalInput) =>
      runAction(
        `resolveApproval:${input.id}`,
        "Could not resolve HALO approval.",
        (envId) =>
          runAtomCommand(
            registry,
            haloResolveApprovalCommand,
            { environmentId: envId, input },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const revokeGrant = useCallback(
    (key: string) =>
      runAction(
        `revokeGrant:${key}`,
        "Could not revoke HALO grant.",
        (envId) =>
          runAtomCommand(
            registry,
            haloRevokeGrantCommand,
            { environmentId: envId, input: { key } },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const clearAnnotations = useCallback(async () => {
    void window.desktopBridge?.halo?.clearOverlay().catch(() => undefined);
    return runAction(
      "clearAnnotations",
      "Could not clear overlay annotations.",
      (envId) =>
        runAtomCommand(
          registry,
          haloClearAnnotationsCommand,
          { environmentId: envId, input: {} },
          { reportFailure: false },
        ),
      (snapshot) => snapshot,
    );
  }, [registry, runAction]);

  const testScreenshot = useCallback(
    (input: { readonly quick?: boolean; readonly ruler?: boolean } = {}) =>
      runAction("testScreenshot", "Could not capture test frame.", (envId) =>
        runAtomCommand(
          registry,
          haloTestScreenshotCommand,
          { environmentId: envId, input },
          { reportFailure: false },
        ),
      ),
    [registry, runAction],
  );

  const testLocate = useCallback(
    (target: string) =>
      runAction("testLocate", "Could not locate UI target.", (envId) =>
        runAtomCommand(
          registry,
          haloTestLocateCommand,
          { environmentId: envId, input: { target } },
          { reportFailure: false },
        ),
      ),
    [registry, runAction],
  );

  const runLocalProcedure = useCallback(
    (input: HaloLocalProcedureInput) =>
      runAction("runLocalProcedure", "Could not run local HALO procedure.", (envId) =>
        runAtomCommand(
          registry,
          haloRunLocalProcedureCommand,
          { environmentId: envId, input },
          { reportFailure: false },
        ),
      ),
    [registry, runAction],
  );

  const saveWorkflow = useCallback(
    (input: HaloSaveWorkflowInput) =>
      runAction(
        "saveWorkflow",
        "Could not save HALO workflow.",
        (envId) =>
          runAtomCommand(
            registry,
            haloSaveWorkflowCommand,
            { environmentId: envId, input },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const deleteWorkflow = useCallback(
    (input: HaloDeleteWorkflowInput) =>
      runAction(
        `deleteWorkflow:${input.id}`,
        "Could not delete HALO workflow.",
        (envId) =>
          runAtomCommand(
            registry,
            haloDeleteWorkflowCommand,
            { environmentId: envId, input },
            { reportFailure: false },
          ),
        (snapshot) => snapshot,
      ),
    [registry, runAction],
  );

  const openPermissionSettings = useCallback(async (permission: HaloPermissionSettingsTarget) => {
    try {
      const desktopHalo = typeof window !== "undefined" ? window.desktopBridge?.halo : undefined;
      if (desktopHalo) {
        await desktopHalo.openPermissionSettings(permission);
        return;
      }
      if (permission === "full-disk-access" && window.desktopBridge?.openSystemSettings) {
        await window.desktopBridge.openSystemSettings("full-disk-access");
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Could not open macOS System Settings.",
      );
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return useMemo(
    () => ({
      state: store.snapshot,
      connected,
      hydrated: store.hydrated,
      busyAction,
      error,
      clearError,
      setArmed,
      kill,
      updateSettings,
      checkPermissions,
      requestPermission,
      restartHelpers,
      resolveApproval,
      revokeGrant,
      clearAnnotations,
      testScreenshot,
      testLocate,
      runLocalProcedure,
      saveWorkflow,
      deleteWorkflow,
      openPermissionSettings,
    }),
    [
      busyAction,
      checkPermissions,
      clearAnnotations,
      clearError,
      connected,
      deleteWorkflow,
      error,
      kill,
      openPermissionSettings,
      requestPermission,
      resolveApproval,
      restartHelpers,
      revokeGrant,
      runLocalProcedure,
      saveWorkflow,
      setArmed,
      store.hydrated,
      store.snapshot,
      testLocate,
      testScreenshot,
      updateSettings,
    ],
  );
}
