import {
  type DesktopHaloVoiceStatus,
  DesktopHaloVoiceStatusSchema,
  type DesktopHaloVoiceSynthesizeInput,
  DesktopHaloVoiceSynthesizeInputSchema,
  type DesktopHaloVoiceSynthesizeResult,
  DesktopHaloVoiceSynthesizeResultSchema,
  HaloOverlayEvent,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { MAC_PERMISSION_SETTINGS_URLS, type MacPermission } from "../permissions/MacPermission.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import {
  createElectronHaloOverlayDeps,
  HaloOverlayController,
  type HaloOverlayRuntimeDeps,
} from "./HaloOverlay.ts";
import { HaloVoiceSynthesizer } from "./HaloVoiceSynthesizer.ts";

const { logWarning } = makeComponentLogger("desktop-halo");

/** Internal detail sentinel sent by the renderer when cancelling speech output directly. */
export const HALO_SPEECH_CANCEL_SENTINEL = "__halo_speech_cancel__";

export const HaloPermissionSchema = Schema.Literals([
  "screen-recording",
  "accessibility",
  "input-monitoring",
  "full-disk-access",
]);

export interface DesktopHaloService {
  readonly setOverlayEnabled: (enabled: boolean) => Effect.Effect<void>;
  readonly setKillShortcutEnabled: (enabled: boolean) => Effect.Effect<void>;
  readonly pushOverlayEvent: (event: HaloOverlayEvent) => Effect.Effect<void>;
  readonly clearOverlay: Effect.Effect<void>;
  readonly openPermissionSettings: (permission: MacPermission) => Effect.Effect<void>;
  readonly triggerEmergencyKill: Effect.Effect<void>;
  readonly getVoiceStatus: Effect.Effect<DesktopHaloVoiceStatus>;
  readonly warmupVoice: Effect.Effect<DesktopHaloVoiceStatus>;
  readonly synthesizeSpeech: (
    input: DesktopHaloVoiceSynthesizeInput,
  ) => Effect.Effect<DesktopHaloVoiceSynthesizeResult>;
}

export class DesktopHalo extends Context.Service<DesktopHalo, DesktopHaloService>()(
  "@alstead/desktop/halo/DesktopHalo",
) {}

export interface MakeDesktopHaloOptions {
  readonly controller?: HaloOverlayController;
  readonly overlayDeps?: HaloOverlayRuntimeDeps;
  readonly voiceSynthesizer?: HaloVoiceSynthesizer;
  readonly openExternalUrl?: (url: string) => Promise<void>;
}

export const make = Effect.fn("desktop.halo.make")(function* (options?: MakeDesktopHaloOptions) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const macPermissions = yield* MacPermissions.MacPermissions;

  const preloadPath = environment.path.join(environment.dirname, "halo-overlay-preload.cjs");
  const voiceDirs: string[] = [];
  const envVoiceDir = process.env.ALSTEAD_HALO_VOICE_DIR?.trim();
  if (envVoiceDir) {
    voiceDirs.push(envVoiceDir);
  }
  if (environment.isPackaged) {
    if (environment.resourcesPath) {
      voiceDirs.push(environment.path.join(environment.resourcesPath, "halo-voice"));
    }
  } else {
    if (environment.rootDir) {
      voiceDirs.push(environment.path.join(environment.rootDir, "native", "halo-voice", "build"));
    }
    if (typeof environment.resolveResourcePathCandidates === "function") {
      voiceDirs.push(...environment.resolveResourcePathCandidates("halo-voice"));
    }
  }

  const voiceSynthesizer =
    options?.voiceSynthesizer ??
    new HaloVoiceSynthesizer({
      voiceDirs,
      isPackaged: environment.isPackaged,
      workerScriptPath: environment.path.join(environment.dirname, "halo", "HaloVoiceWorker.cjs"),
      onWarning: (message, cause) => {
        void Effect.runPromise(logWarning(message, { cause }));
      },
    });

  const controller =
    options?.controller ??
    new HaloOverlayController(
      options?.overlayDeps ??
        createElectronHaloOverlayDeps({
          platform: environment.platform,
          preloadPath,
          onEmergencyKill: () => {
            voiceSynthesizer.cancelAll();
          },
          onWarning: (message, cause) => {
            void Effect.runPromise(logWarning(message, { cause }));
          },
        }),
    );

  const openExternalUrl =
    options?.openExternalUrl ?? ((url: string) => Electron.shell.openExternal(url));

  yield* electronApp.on("before-quit", () => {
    controller.dispose();
    voiceSynthesizer.dispose();
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      controller.dispose();
      voiceSynthesizer.dispose();
    }),
  );

  return DesktopHalo.of({
    setOverlayEnabled: (enabled) =>
      Effect.sync(() => {
        controller.setEnabled(enabled);
      }),
    setKillShortcutEnabled: (enabled) =>
      Effect.sync(() => {
        controller.setKillShortcutEnabled(enabled);
      }),
    pushOverlayEvent: (event) =>
      Effect.sync(() => {
        if (event.type === "hud.state" && event.detail === HALO_SPEECH_CANCEL_SENTINEL) {
          voiceSynthesizer.cancelAll();
          return;
        }
        if (event.type === "hud.state" && event.phase === "hearing") {
          voiceSynthesizer.cancelAll();
        }
        controller.pushEvent(event);
      }),
    clearOverlay: Effect.sync(() => {
      controller.clearOverlay();
    }),
    openPermissionSettings: Effect.fn("desktop.halo.openPermissionSettings")(function* (
      permission: MacPermission,
    ) {
      if (environment.platform !== "darwin") {
        return;
      }
      const owner = Option.getOrNull(yield* electronWindow.focusedMainOrFirst);
      const settingsUrl = MAC_PERMISSION_SETTINGS_URLS[permission];
      const opened = yield* Effect.tryPromise(() => openExternalUrl(settingsUrl)).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          logWarning("failed to open macOS permission settings pane", {
            permission,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (opened) {
        yield* macPermissions.showHelper(permission, owner);
      }
    }),
    triggerEmergencyKill: Effect.sync(() => {
      voiceSynthesizer.cancelAll();
      controller.triggerEmergencyKill();
    }),
    getVoiceStatus: Effect.sync(() => voiceSynthesizer.getStatus()),
    warmupVoice: Effect.promise(() => voiceSynthesizer.warmup()),
    synthesizeSpeech: (input) =>
      Effect.tryPromise(() =>
        voiceSynthesizer.synthesize(input, input.cancelPrior ? { cancelPrior: true } : undefined),
      ).pipe(
        Effect.catch((cause) =>
          logWarning("bundled Kokoro TTS synthesis failed", { cause }).pipe(
            Effect.as<DesktopHaloVoiceSynthesizeResult>({
              pcm16Base64: "",
              sampleRate: 24_000,
              voiceId: input.voiceId ?? "af_heart",
              durationMs: 0,
              synthesisMs: 0,
            }),
          ),
        ),
      ),
  });
});

export const layer = Layer.effect(DesktopHalo, make());

export const setOverlayEnabledMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_SET_OVERLAY_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.halo.setOverlayEnabled")(function* (enabled) {
    const halo = yield* DesktopHalo;
    yield* halo.setOverlayEnabled(enabled);
  }),
});

export const setKillShortcutEnabledMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_SET_KILL_SHORTCUT_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.halo.setKillShortcutEnabled")(function* (enabled) {
    const halo = yield* DesktopHalo;
    yield* halo.setKillShortcutEnabled(enabled);
  }),
});

export const pushOverlayEventMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_PUSH_OVERLAY_EVENT_CHANNEL,
  payload: HaloOverlayEvent,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.halo.pushOverlayEvent")(function* (event) {
    const halo = yield* DesktopHalo;
    yield* halo.pushOverlayEvent(event);
  }),
});

export const clearOverlayMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_CLEAR_OVERLAY_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.halo.clearOverlay")(function* () {
    const halo = yield* DesktopHalo;
    yield* halo.clearOverlay;
  }),
});

export const openPermissionSettingsMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_OPEN_PERMISSION_SETTINGS_CHANNEL,
  payload: HaloPermissionSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.halo.openPermissionSettings")(function* (permission) {
    const halo = yield* DesktopHalo;
    yield* halo.openPermissionSettings(permission);
  }),
});

export const getVoiceStatusMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_GET_VOICE_STATUS_CHANNEL,
  payload: Schema.Void,
  result: DesktopHaloVoiceStatusSchema,
  handler: Effect.fn("desktop.ipc.halo.getVoiceStatus")(function* () {
    const halo = yield* DesktopHalo;
    return yield* halo.getVoiceStatus;
  }),
});

export const warmupVoiceMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_WARMUP_VOICE_CHANNEL,
  payload: Schema.Void,
  result: DesktopHaloVoiceStatusSchema,
  handler: Effect.fn("desktop.ipc.halo.warmupVoice")(function* () {
    const halo = yield* DesktopHalo;
    return yield* halo.warmupVoice;
  }),
});

export const synthesizeSpeechMethod = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HALO_SYNTHESIZE_SPEECH_CHANNEL,
  payload: DesktopHaloVoiceSynthesizeInputSchema,
  result: DesktopHaloVoiceSynthesizeResultSchema,
  handler: Effect.fn("desktop.ipc.halo.synthesizeSpeech")(function* (input) {
    const halo = yield* DesktopHalo;
    return yield* halo.synthesizeSpeech(input);
  }),
});

export const installDesktopHaloIpcHandlers = Effect.fn("desktop.ipc.installHalo")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* ipc.handle(setOverlayEnabledMethod);
  yield* ipc.handle(setKillShortcutEnabledMethod);
  yield* ipc.handle(pushOverlayEventMethod);
  yield* ipc.handle(clearOverlayMethod);
  yield* ipc.handle(openPermissionSettingsMethod);
  yield* ipc.handle(getVoiceStatusMethod);
  yield* ipc.handle(warmupVoiceMethod);
  yield* ipc.handle(synthesizeSpeechMethod);
});
