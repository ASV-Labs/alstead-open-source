import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@alstead/contracts";
import { resolveSpeechPostProcessingAvailability } from "@alstead/shared/serverSettings";
import {
  postProcessEnvironmentTranscript,
  VOICE_RECORDING_LIMIT_SECONDS,
  voiceInputBlocksSubmission,
  type VoiceInputState,
} from "@alstead/client-runtime/voice-input";
import {
  AudioModule,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  setIsAudioActiveAsync,
  type RecorderState,
  type RecordingStatus,
} from "expo-audio";
import { File } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Alert, AppState, Platform } from "react-native";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useSharedValue } from "react-native-reanimated";

import {
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "../../lib/microphonePriority";
import * as Runtime from "../../lib/runtime";
import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { getNativeShowcaseScene } from "../showcase/nativeShowcaseScene";
import { createLazyVoiceRecorder, type LazyVoiceRecorder } from "./lazyVoiceRecorder";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { VoiceInputSession } from "./voiceInputSession";

const INITIAL_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const VOICE_METERING_INTERVAL_MS = 80;
// The native constructor takes platform-flattened options, as `useAudioRecorder`
// builds them with expo-audio's internal `createRecordingOptions`.
const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;
const VOICE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

async function releaseVoiceRecordingAudio(): Promise<void> {
  try {
    await setAudioModeAsync({ allowsRecording: false });
  } finally {
    // Expo does not deactivate AVAudioSession when recording stops or its
    // category changes. Explicit deactivation resumes interrupted app audio.
    await setIsAudioActiveAsync(false);
  }
}

async function configureVoiceRecordingAudio(): Promise<void> {
  try {
    await setAudioModeAsync({
      allowsRecording: true,
      interruptionMode: "doNotMix",
      playsInSilentMode: true,
      shouldPlayInBackground: false,
    });
    await setIsAudioActiveAsync(true);
  } catch (error) {
    try {
      await releaseVoiceRecordingAudio();
    } catch {
      // Keep the setup error. The controller has not started a recorder yet.
    }
    throw error;
  }
}

const VoiceInputContext = createContext<ReturnType<typeof useVoiceInputRuntime> | null>(null);

export function VoiceInputProvider({ children }: { readonly children: ReactNode }) {
  const runtime = useVoiceInputRuntime();
  return <VoiceInputContext value={runtime}>{children}</VoiceInputContext>;
}

export function useGlobalVoiceInput() {
  const context = use(VoiceInputContext);
  if (!context) throw new Error("Voice input provider is missing.");
  return context;
}

function cleanupContext(draft: {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
}) {
  const limit = 1_024;
  const start = Math.max(0, Math.min(draft.selection.start, draft.text.length));
  const end = Math.max(start, Math.min(draft.selection.end, draft.text.length));
  const before = draft.text.slice(Math.max(0, start - limit), start);
  const selected = draft.text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + draft.text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

export type MobilePromptModeAvailability = {
  readonly ready: boolean;
  readonly unavailableReason: string | null;
};

function useVoiceInputRuntime() {
  const registry = use(RegistryContext);
  // Dictation reads and records microphones without subscribing the provider to preferences.
  useAtomMount(mobilePreferencesAtom);
  useAtomMount(updateMobilePreferencesAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const promptModeEnabled =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.dictationPromptMode === true;

  const inspectPromptMode = useCallback(
    (environmentId: EnvironmentId | null) => {
      if (!environmentId) {
        return {
          ready: false,
          prepared: null,
          unavailableReason: "Connect a computer to use Slop-to-Prompt.",
        };
      }
      const prepared = Option.getOrNull(
        registry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      const serverConfig = registry.get(serverEnvironment.configValueAtom(environmentId));
      if (!prepared || !serverConfig) {
        return {
          ready: false,
          prepared: null,
          unavailableReason: "Connect this computer to use Slop-to-Prompt.",
        };
      }
      if (serverConfig.environment.capabilities.voiceTranscription !== true) {
        return {
          ready: false,
          prepared: null,
          unavailableReason: "This computer does not support voice post-processing.",
        };
      }
      const availability = resolveSpeechPostProcessingAvailability(
        serverConfig.settings,
        serverConfig.providers,
      );
      if (!availability.ready) {
        const unavailableReason =
          availability.reason === "no-local-model"
            ? "Start your local model or choose a post-processing model on your computer's Voice settings."
            : availability.reason === "selected-model-unavailable"
              ? "Your configured post-processing model is unavailable. Pick an available model in Voice settings."
              : "Configure a local or API provider and select a post-processing model in Voice settings.";
        return { ready: false, prepared, unavailableReason };
      }
      return { ready: true, prepared, unavailableReason: null };
    },
    [registry],
  );
  const [{ state, ownerKey, label }, setState] = useState({
    state: INITIAL_STATE,
    ownerKey: null as string | null,
    label: null as string | null,
  });
  const [focusedOwners, setFocusedOwners] = useState<ReadonlySet<string>>(new Set());
  const setOwnerFocused = useCallback((key: string, focused: boolean) => {
    setFocusedOwners((current) => {
      const next = new Set(current);
      if (focused) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const keepAwakeId = useId();
  const keepAwakeSessionRef = useRef(0);
  const elapsedSecondsRef = useRef(0);
  const audioLevelsRef = useRef(Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0));
  const audioLevels = useSharedValue(audioLevelsRef.current);
  const sessionRef = useRef<VoiceInputSession | null>(null);
  const recorderRef = useRef<LazyVoiceRecorder<RecorderState> | null>(null);

  if (!sessionRef.current || !recorderRef.current) {
    // The native recorder is created when dictation starts, not on app launch.
    const recorder = createLazyVoiceRecorder({
      create: () => new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS),
      onStatus: (status: RecordingStatus) => {
        sessionRef.current?.controller.handleRecorderStatus({
          isFinished: status.isFinished,
          hasError: status.hasError || status.mediaServicesDidReset === true,
          error: status.error,
          url: status.url,
        });
      },
      // Read when recording starts so preference changes do not re-render every composer.
      selectInput: (inputs) => {
        const preferences = registry.get(mobilePreferencesAtom);
        if (!AsyncResult.isSuccess(preferences)) return null;
        const known = microphoneOrder(preferences.value.microphones);
        const order = rememberMicrophones(known, inputs);
        if (order !== known) {
          registry.set(updateMobilePreferencesAtom, {
            transform: (current) => ({
              microphones: rememberMicrophones(microphoneOrder(current.microphones), inputs),
            }),
          });
        }
        return preferredMicrophoneInput(inputs, order);
      },
    });
    recorderRef.current = recorder;
    sessionRef.current = new VoiceInputSession({
      recorder,
      getTranscriber: getLocalVoiceTranscriber,
      requestPermission: async () => {
        const permission = await requestRecordingPermissionsAsync();
        return { granted: permission.granted, canAskAgain: permission.canAskAgain };
      },
      configureRecording: configureVoiceRecordingAudio,
      releaseRecording: releaseVoiceRecordingAudio,
      deleteRecording: (uri) => new File(uri).delete(),
      postProcess: (transcript, options) => {
        const currentPrefs = registry.get(mobilePreferencesAtom);
        const promptModeOn =
          AsyncResult.isSuccess(currentPrefs) && currentPrefs.value.dictationPromptMode === true;
        if (!promptModeOn) return null;
        const targetEnvironmentId = sessionRef.current?.environmentId ?? null;
        const status = inspectPromptMode(targetEnvironmentId);
        if (!status.ready || !status.prepared) {
          return Promise.reject(
            new Error(
              status.unavailableReason ??
                "Select a local or API post-processing model in Voice settings to use Slop-to-Prompt.",
            ),
          );
        }
        return Runtime.runtime
          .runPromise(
            postProcessEnvironmentTranscript(
              status.prepared,
              transcript,
              cleanupContext(options.draft),
              {
                speechCustomWords: [],
                speechPostProcessingPrompt: { mode: "default", customInstructions: "" },
                intent: "prompt",
              },
              () => {
                const latest = registry.get(mobilePreferencesAtom);
                return AsyncResult.isSuccess(latest) && latest.value.dictationPromptMode === true;
              },
            ),
            { signal: options.signal },
          )
          .then((result) => result.text);
      },
      onPostProcessingError: (error) => {
        const detail =
          error instanceof Error && error.message
            ? `${error.message} The original transcript was added.`
            : "The original transcript was added.";
        Alert.alert("Slop-to-Prompt failed", detail);
      },
      onStateChange: (nextState) =>
        setState({
          state: nextState,
          ownerKey: sessionRef.current?.ownerKey ?? null,
          label: sessionRef.current?.label ?? null,
        }),
    });
  }

  const session = sessionRef.current;
  const controller = session.controller;
  const recorder = recorderRef.current;

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      // iOS reports `inactive` while its permission dialog is open. Only the
      // real background state cancels preparation; recorder status handles
      // calls and route interruptions during capture.
      if (nextState === "background") controller.appMovedToBackground();
    });
    return () => subscription.remove();
  }, [controller]);

  useEffect(
    () => () => {
      // Dispose first so an active recording is stopped before the recorder is released.
      controller.dispose();
      recorder.release();
    },
    [controller, recorder],
  );

  useEffect(() => {
    if (state.phase !== "recording") return;

    const tag = `voice-input:${keepAwakeId}:${++keepAwakeSessionRef.current}`;
    const activation = activateKeepAwakeAsync(tag);
    void activation.catch(() => {});
    return () => {
      // Release after activation settles, even if the recording ends immediately.
      void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
    };
  }, [keepAwakeId, state.phase]);

  useEffect(() => {
    if (state.phase !== "preparing" && state.phase !== "recording") return;

    if (audioLevelsRef.current.some((level) => level !== 0)) {
      audioLevelsRef.current = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);
      audioLevels.value = audioLevelsRef.current;
    }
    if (elapsedSecondsRef.current !== 0) {
      elapsedSecondsRef.current = 0;
      setElapsedSeconds(0);
    }
    if (state.phase !== "recording") return;

    const sampleRecording = () => {
      if (controller.currentState.phase !== "recording") return;
      const status = recorder.getStatus();
      if (!status?.isRecording) return;

      const level = normalizeVoiceInputDecibels(status.metering);
      const history = audioLevelsRef.current;
      if (level !== 0 || history.some((sample) => sample !== 0)) {
        const nextLevels = [...history.slice(1), level];
        audioLevelsRef.current = nextLevels;
        audioLevels.value = nextLevels;
      }

      const nextElapsedSeconds = Math.min(
        VOICE_RECORDING_LIMIT_SECONDS,
        Math.max(0, Math.floor(status.durationMillis / 1_000)),
      );
      if (nextElapsedSeconds !== elapsedSecondsRef.current) {
        elapsedSecondsRef.current = nextElapsedSeconds;
        setElapsedSeconds(nextElapsedSeconds);
      }
    };

    sampleRecording();
    const intervalId = setInterval(sampleRecording, VOICE_METERING_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [audioLevels, controller, recorder, state.phase]);

  const stop = useCallback(() => controller.stop(), [controller]);
  const cancel = useCallback(() => controller.cancel(), [controller]);
  const skipPostProcessing = useCallback(() => controller.skipPostProcessing(), [controller]);

  const getPromptModeAvailability = useCallback(
    (environmentId: EnvironmentId | null): MobilePromptModeAvailability => {
      const status = inspectPromptMode(environmentId);
      return { ready: status.ready, unavailableReason: status.unavailableReason };
    },
    [inspectPromptMode],
  );

  const togglePromptMode = useCallback(
    (environmentId: EnvironmentId | null): boolean => {
      const current = registry.get(mobilePreferencesAtom);
      const currentlyEnabled =
        AsyncResult.isSuccess(current) && current.value.dictationPromptMode === true;
      if (currentlyEnabled) {
        registry.set(updateMobilePreferencesAtom, { dictationPromptMode: false });
        return false;
      }
      const status = inspectPromptMode(environmentId);
      if (!status.ready) {
        Alert.alert(
          "Select a model for Slop-to-Prompt",
          status.unavailableReason ??
            "Configure a local or API post-processing model in Voice settings before enabling Slop-to-Prompt.",
        );
        return false;
      }
      registry.set(updateMobilePreferencesAtom, { dictationPromptMode: true });
      return true;
    },
    [inspectPromptMode, registry],
  );

  return {
    // Store screenshots show the dictation button even on simulators, whose
    // on-device transcription is unavailable.
    isAvailable: getLocalVoiceTranscriber() !== null || getNativeShowcaseScene() !== null,
    state,
    audioLevels,
    elapsedSeconds,
    isBusy: voiceInputBlocksSubmission(state),
    ownerKey,
    label,
    focusedOwners,
    setOwnerFocused,
    session,
    promptModeEnabled,
    getPromptModeAvailability,
    togglePromptMode,
    stop,
    cancel,
    skipPostProcessing,
  };
}
