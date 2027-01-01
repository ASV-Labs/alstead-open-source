import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@alstead/client-runtime/environment";
import { runAtomCommand } from "@alstead/client-runtime/state/runtime";
import {
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getEnvironmentSpeechStreamUrl,
  openSpeechStream,
  selectEnvironmentSpeechModel,
  transcribeEnvironmentPcm,
} from "@alstead/client-runtime/voice-input";
import {
  DEFAULT_HALO_SETTINGS,
  DEFAULT_RUNTIME_MODE,
  type DesktopHaloHudActionEvent,
  type EnvironmentId,
  type HaloHudPhase,
  type HaloLocalProcedureInput,
  type HaloVoiceEngine,
  type HaloVoicePresetId,
  type HaloWorkflow,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScopedThreadRef,
  type ServerProvider,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
  type ThreadId,
} from "@alstead/contracts";
import { chooseSetupSpeechModel, resolveSpeechVocabulary } from "@alstead/shared/speech";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";

import {
  buildHaloVoicePrompt,
  concatFloat32ChunksToBytes,
  describeHaloToolActivity,
  extractSpeakableStreamingDelta,
  formatHaloMicroFeedback,
  formatTextForSpeech,
  isHighConsequenceGuardCode,
  isUtteranceEligibleForApproval,
  parseHaloVoiceCommand,
  type HaloLiveScreenContext,
  type HaloVoiceReflex,
} from "../components/halo/haloVoiceLogic";
import { useComposerDraftStore } from "../composerDraftStore";
import { newMessageId, newThreadId } from "../lib/utils";
import { getDefaultServerModel } from "../providerModels";
import { preferredSpeechLanguages } from "../speech/preferredSpeechLanguages";
import { runEnvironmentSpeech } from "../speech/runEnvironmentSpeech";
import workletUrl from "../speech/pcmWorklet.ts?worker&url";
import { readProjects, useThreadProjection } from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { usePreparedConnection } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  haloKillCommand,
  haloLiveContextCommand,
  haloResolveApprovalCommand,
  haloRunLocalProcedureCommand,
  haloSaveWorkflowCommand,
  registerHaloVoiceEmergencyStop,
  useHaloState,
} from "./useHalo";
import { useClientSettings, usePrimarySettings } from "./useSettings";

export function isLocalServerProvider(provider: ServerProvider): boolean {
  return provider.inference === "local" || Boolean(provider.inferenceServerId);
}

const HALO_FAST_REASONING_OPTION_ID_RE =
  /^(?:reasoning_?effort|effort|thinking_?effort|thinking_?level)$/i;
const HALO_FAST_REASONING_PREFERENCE = ["low", "minimal", "none", "fast", "off", "medium"] as const;

/**
 * Ensures HALO interactive desktop-control turns run at low-latency reasoning effort
 * when the resolved model advertises a reasoning effort selector and the caller did not
 * explicitly pin a specific effort level.
 */
export function withFastHaloModelOptions(
  selection: ModelSelection,
  serverProviders: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const provider = serverProviders.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return selection;
  const model = provider.models.find((entry) => entry.slug === selection.model);
  const descriptors = model?.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return selection;

  const existingOptions = selection.options ?? [];
  let added: Array<{ readonly id: string; readonly value: string }> | null = null;

  for (const descriptor of descriptors) {
    if (descriptor.type !== "select" || !HALO_FAST_REASONING_OPTION_ID_RE.test(descriptor.id)) {
      continue;
    }
    if (existingOptions.some((opt) => opt.id === descriptor.id)) {
      continue;
    }
    const preferred = HALO_FAST_REASONING_PREFERENCE.map((target) =>
      descriptor.options.find((opt) => opt.id.toLowerCase() === target),
    ).find((opt): opt is NonNullable<typeof opt> => opt !== undefined);
    if (preferred) {
      added ??= [];
      added.push({ id: descriptor.id, value: preferred.id });
    }
  }

  if (!added || added.length === 0) return selection;
  return {
    ...selection,
    options: [...existingOptions, ...added],
  };
}

/**
 * Resolves which provider/model HALO should use for its decision turns.
 * Priority:
 * 1. Explicit HALO override (`haloState.settings.modelSelection`) if enabled.
 * 2. Workshop server `defaultModelSelection` if enabled.
 * 3. Sticky model on the first non-local (cloud) enabled provider.
 * 4. Default model on the first non-local (cloud) enabled provider.
 * 5. Sticky model on any enabled provider (local fallback).
 * 6. Default model on the first enabled (or first available) provider.
 */
export function resolveHaloModelSelection(input: {
  readonly explicitSelection: ModelSelection | null | undefined;
  readonly defaultSelection: ModelSelection | null | undefined;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly stickyByProvider: Readonly<Record<string, ModelSelection | undefined>>;
}): ModelSelection | null {
  const { explicitSelection, defaultSelection, serverProviders, stickyByProvider } = input;
  const isEnabled = (instanceId: string): boolean =>
    serverProviders.some((p) => p.instanceId === instanceId && p.enabled);
  const finalize = (selection: ModelSelection): ModelSelection =>
    withFastHaloModelOptions(selection, serverProviders);

  if (explicitSelection && explicitSelection.model && isEnabled(explicitSelection.instanceId)) {
    return finalize(explicitSelection);
  }
  if (defaultSelection && defaultSelection.model && isEnabled(defaultSelection.instanceId)) {
    return finalize(defaultSelection);
  }

  for (const provider of serverProviders) {
    if (!provider.enabled || isLocalServerProvider(provider)) continue;
    const sticky = stickyByProvider[provider.instanceId];
    if (sticky && sticky.model) {
      return finalize(sticky);
    }
  }
  const firstCloudEnabled = serverProviders.find((p) => p.enabled && !isLocalServerProvider(p));
  if (firstCloudEnabled) {
    const model = getDefaultServerModel(serverProviders, firstCloudEnabled.driver);
    return finalize({ instanceId: firstCloudEnabled.instanceId, model });
  }

  for (const provider of serverProviders) {
    if (!provider.enabled) continue;
    const sticky = stickyByProvider[provider.instanceId];
    if (sticky && sticky.model) {
      return finalize(sticky);
    }
  }
  const firstEnabled = serverProviders.find((p) => p.enabled) ?? serverProviders[0];
  if (!firstEnabled) return null;
  const model = getDefaultServerModel(serverProviders, firstEnabled.driver);
  return finalize({ instanceId: firstEnabled.instanceId, model });
}

export interface HaloVoiceState {
  readonly active: boolean;
  readonly phase: HaloHudPhase;
  readonly muted: boolean;
  readonly level: number;
  readonly outputLevel: number;
  readonly micLabel: string | null;
  readonly transcript: string | null;
  readonly detail: string | null;
  readonly receipt: string | null;
  readonly lastUserPrompt: string | null;
  readonly error: string | null;
  readonly sessionThreadRef: ScopedThreadRef | null;
}

const INITIAL_VOICE_STATE: HaloVoiceState = {
  active: false,
  phase: "muted",
  muted: false,
  level: 0,
  outputLevel: 0,
  micLabel: null,
  transcript: null,
  detail: null,
  receipt: null,
  lastUserPrompt: null,
  error: null,
  sessionThreadRef: null,
};

let voiceState: HaloVoiceState = INITIAL_VOICE_STATE;
const voiceListeners = new Set<() => void>();

function emitVoiceState(): void {
  for (const listener of voiceListeners) {
    listener();
  }
}

function updateVoiceState(patch: Partial<HaloVoiceState>): void {
  voiceState = { ...voiceState, ...patch };
  emitVoiceState();
}

export function getHaloVoiceState(): HaloVoiceState {
  return voiceState;
}

export function subscribeHaloVoiceState(listener: () => void): () => void {
  voiceListeners.add(listener);
  return () => {
    voiceListeners.delete(listener);
  };
}

export function useHaloVoiceState(): HaloVoiceState {
  return useSyncExternalStore(
    subscribeHaloVoiceState,
    getHaloVoiceState,
    () => INITIAL_VOICE_STATE,
  );
}

export function setHaloVoiceMuted(muted: boolean): void {
  if (voiceState.muted === muted) return;
  updateVoiceState({
    muted,
    ...(voiceState.active
      ? {
          phase: muted ? "muted" : "listening",
          level: muted ? 0 : voiceState.level,
          detail: muted ? "Microphone muted" : "Just speak to control your Mac",
        }
      : {}),
  });
}

export function toggleHaloVoiceMute(): void {
  setHaloVoiceMuted(!voiceState.muted);
}

let activeSpeechGeneration = 0;
let speechOutputActive = false;
let kokoroVerifiedWorking = false;
let playbackAudioContext: AudioContext | null = null;
let activePlaybackSource: AudioBufferSourceNode | null = null;
let activeOutputMeterTimer: number | null = null;
const speechCancelListeners = new Set<() => void>();
const workflowTriggerListeners = new Set<(workflow: HaloWorkflow) => void>();

export function triggerHaloWorkflow(workflow: HaloWorkflow): boolean {
  if (workflowTriggerListeners.size === 0) return false;
  for (const listener of workflowTriggerListeners) {
    listener(workflow);
  }
  return true;
}

function stopOutputMeter(): void {
  if (activeOutputMeterTimer !== null && typeof window !== "undefined") {
    window.clearInterval(activeOutputMeterTimer);
    activeOutputMeterTimer = null;
  }
  if (voiceState.outputLevel !== 0) {
    updateVoiceState({ outputLevel: 0 });
  }
}

export function isHaloSpeechOutputActive(): boolean {
  return speechOutputActive;
}

export function onHaloSpeechCancelled(listener: () => void): () => void {
  speechCancelListeners.add(listener);
  return () => {
    speechCancelListeners.delete(listener);
  };
}

function notifySpeechCancelled(): void {
  speechOutputActive = false;
  stopOutputMeter();
  for (const listener of speechCancelListeners) {
    try {
      listener();
    } catch {
      // Never allow one listener failure to leave other speaking refs stuck.
    }
  }
}

function stopActiveAudioPlayback(): void {
  stopOutputMeter();
  if (activePlaybackSource) {
    try {
      activePlaybackSource.onended = null;
      activePlaybackSource.stop();
      activePlaybackSource.disconnect();
    } catch {
      // Ignore already-stopped source errors.
    }
    activePlaybackSource = null;
  }
}

/** Sentinel pushed via pushOverlayEvent to cancel queued Kokoro ONNX work directly in DesktopHalo. */
export const HALO_SPEECH_CANCEL_SENTINEL = "__halo_speech_cancel__";

function notifyDesktopSpeechCancel(): void {
  if (typeof window === "undefined") return;
  const desktopHalo = window.desktopBridge?.halo;
  if (!desktopHalo?.pushOverlayEvent) return;
  void desktopHalo
    .pushOverlayEvent({
      type: "hud.state",
      visible: voiceState.active,
      phase: voiceState.muted ? "muted" : "listening",
      detail: HALO_SPEECH_CANCEL_SENTINEL,
    })
    .catch(() => undefined);
}

export function closeHaloAudioPlayback(): void {
  stopActiveAudioPlayback();
  kokoroVerifiedWorking = false;
  if (playbackAudioContext) {
    const ctx = playbackAudioContext;
    playbackAudioContext = null;
    void ctx.close().catch(() => undefined);
  }
}

export function cancelHaloSpeechOutput(): void {
  activeSpeechGeneration += 1;
  stopActiveAudioPlayback();
  notifyDesktopSpeechCancel();
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore speech synthesis errors on unsupported platforms.
    }
  }
  notifySpeechCancelled();
}

export interface HaloSpeechOutputOptions {
  readonly voiceEngine?: HaloVoiceEngine;
  readonly voiceId?: HaloVoicePresetId;
  readonly voiceSpeed?: number;
  /** When true (live hands-free session), never fall back to system TTS if session disarmed or user barged in. */
  readonly requireActiveSession?: boolean;
  /** When true, skip falling back to system speechSynthesis if Kokoro synthesis/playback fails. */
  readonly suppressSystemFallback?: boolean;
  /** Optional predicate checked before starting synthesis/playback; if false, abort silently. */
  readonly shouldContinue?: () => boolean;
}

function decodePcm16Base64ToFloat32(pcm16Base64: string): Float32Array {
  const binary = window.atob(pcm16Base64);
  const byteLength = binary.length;
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleCount = Math.floor(byteLength / 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function splitSpeechSentences(text: string): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const raw = cleaned.split(/(?<=[.!?])\s+/).filter((part) => part.trim().length > 0);
  if (raw.length <= 1) return [cleaned];
  // Group very short trailing fragments so cadence stays smooth.
  const grouped: string[] = [];
  for (const part of raw) {
    const prev = grouped[grouped.length - 1];
    if (prev && prev.length + 1 + part.length <= 120 && grouped.length > 0 && prev.length < 40) {
      grouped[grouped.length - 1] = `${prev} ${part}`;
    } else {
      grouped.push(part);
    }
  }
  return grouped;
}

async function playPcm16Buffer(
  pcm16Base64: string,
  sampleRate: number,
  generation: number,
): Promise<boolean> {
  if (!pcm16Base64 || generation !== activeSpeechGeneration) return false;
  const samples = decodePcm16Base64ToFloat32(pcm16Base64);
  if (samples.length === 0 || generation !== activeSpeechGeneration) return false;
  const AudioCtx = window.AudioContext;
  if (!AudioCtx) return false;
  if (!playbackAudioContext || playbackAudioContext.state === "closed") {
    playbackAudioContext = new AudioCtx();
  }
  if (playbackAudioContext.state === "suspended") {
    await playbackAudioContext.resume().catch(() => undefined);
  }
  if (generation !== activeSpeechGeneration) return false;

  const buffer = playbackAudioContext.createBuffer(1, samples.length, sampleRate);
  buffer.getChannelData(0).set(samples);

  return await new Promise<boolean>((resolve) => {
    if (generation !== activeSpeechGeneration || !playbackAudioContext) {
      resolve(false);
      return;
    }
    stopActiveAudioPlayback();
    const source = playbackAudioContext.createBufferSource();
    source.buffer = buffer;
    let analyser: AnalyserNode | null = null;
    if (typeof playbackAudioContext.createAnalyser === "function") {
      try {
        analyser = playbackAudioContext.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyser.connect(playbackAudioContext.destination);
        const timeData = new Float32Array(analyser.fftSize);
        activeOutputMeterTimer = window.setInterval(() => {
          if (!analyser || generation !== activeSpeechGeneration) {
            stopOutputMeter();
            return;
          }
          analyser.getFloatTimeDomainData(timeData);
          let sumSq = 0;
          for (let i = 0; i < timeData.length; i += 1) {
            const sample = timeData[i]!;
            sumSq += sample * sample;
          }
          const rms = Math.sqrt(sumSq / timeData.length);
          const scaled = Math.max(0, Math.min(1, rms * 3.8));
          updateVoiceState({ outputLevel: scaled });
        }, 80);
      } catch {
        analyser = null;
        source.connect(playbackAudioContext.destination);
      }
    } else {
      source.connect(playbackAudioContext.destination);
    }
    activePlaybackSource = source;
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(safetyTimer);
      stopOutputMeter();
      if (activePlaybackSource === source) {
        activePlaybackSource = null;
      }
      try {
        source.disconnect();
        analyser?.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      resolve(completed);
    };
    const expectedMs = Math.ceil((samples.length / sampleRate) * 1000) + 1500;
    const safetyTimer = window.setTimeout(() => finish(false), Math.max(4_000, expectedMs));
    source.onended = () => finish(generation === activeSpeechGeneration);
    try {
      source.start(0);
    } catch {
      finish(false);
    }
  });
}

function speakWithSystemSynthesis(
  text: string,
  speed: number,
  gen: number,
  callbacks: { readonly onStart: () => void; readonly onEnd: () => void },
): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || !text.trim()) {
    if (gen === activeSpeechGeneration) callbacks.onEnd();
    return;
  }
  try {
    const synth = window.speechSynthesis;
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = Math.min(1.3, Math.max(0.8, speed));
    utterance.pitch = 1.0;
    const voices = synth.getVoices();
    const preferred =
      voices.find((v) => v.lang.startsWith("en") && /\(premium\)|\(enhanced\)/i.test(v.name)) ??
      voices.find(
        (v) => v.lang.startsWith("en") && /zoe|ava|evan|allison|samantha|nicky|alex/i.test(v.name),
      ) ??
      voices.find((v) => v.lang.startsWith("en") && v.localService) ??
      voices.find((v) => v.lang.startsWith("en"));
    if (preferred) {
      utterance.voice = preferred;
    }
    let finished = false;
    // Safety cap so a stalled macOS speechSynthesis event never wedges the mic.
    const safetyMs = Math.min(25_000, Math.max(4_000, text.length * 95));
    const timer = window.setTimeout(() => {
      if (finished || gen !== activeSpeechGeneration) return;
      finished = true;
      callbacks.onEnd();
    }, safetyMs);
    const wrappedFinish = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      if (gen !== activeSpeechGeneration) return;
      callbacks.onEnd();
    };
    utterance.addEventListener("end", wrappedFinish, { once: true });
    utterance.addEventListener("error", wrappedFinish, { once: true });
    if (gen !== activeSpeechGeneration) return;
    callbacks.onStart();
    synth.speak(utterance);
  } catch {
    if (gen === activeSpeechGeneration) {
      callbacks.onEnd();
    }
  }
}

function speakConcise(
  text: string,
  callbacks: { readonly onStart: () => void; readonly onEnd: () => void },
  options: HaloSpeechOutputOptions = {},
): void {
  if (options.shouldContinue && !options.shouldContinue()) {
    callbacks.onEnd();
    return;
  }

  const gen = ++activeSpeechGeneration;
  stopActiveAudioPlayback();
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore cancel errors.
    }
  }
  notifySpeechCancelled();

  const wrappedCallbacks = {
    onStart: () => {
      if (gen !== activeSpeechGeneration) return;
      speechOutputActive = true;
      callbacks.onStart();
    },
    onEnd: () => {
      if (gen !== activeSpeechGeneration) return;
      speechOutputActive = false;
      callbacks.onEnd();
    },
  };

  const trimmed = text
    .replace(
      /\bH(?:\s*\.\s*|\s*-\s*)A(?:\s*\.\s*|\s*-\s*)L(?:\s*\.\s*|\s*-\s*)O\.?(?=$|[\s,;:!?'"’”)\].…])/giu,
      "Halo",
    )
    .replace(/\bHALO\b/gu, "Halo")
    .trim();
  const engine = options.voiceEngine ?? DEFAULT_HALO_SETTINGS.voiceEngine;
  const voiceId = options.voiceId ?? DEFAULT_HALO_SETTINGS.voiceId;
  const speed = options.voiceSpeed ?? DEFAULT_HALO_SETTINGS.voiceSpeed;

  if (!trimmed || engine === "off" || typeof window === "undefined") {
    notifyDesktopSpeechCancel();
    wrappedCallbacks.onEnd();
    return;
  }

  const desktopHalo = window.desktopBridge?.halo;
  if (engine === "kokoro" && desktopHalo?.synthesizeSpeech) {
    const sentences = splitSpeechSentences(trimmed);
    void (async () => {
      let started = false;
      let playedAny = false;
      try {
        let nextSynthesis = desktopHalo.synthesizeSpeech({
          text: sentences[0]!,
          voiceId,
          speed,
          cancelPrior: true,
        });
        for (let i = 0; i < sentences.length; i += 1) {
          const result = await nextSynthesis;
          if (gen !== activeSpeechGeneration) return;
          if (options.shouldContinue && !options.shouldContinue()) {
            wrappedCallbacks.onEnd();
            return;
          }
          if (i + 1 < sentences.length) {
            nextSynthesis = desktopHalo.synthesizeSpeech({
              text: sentences[i + 1]!,
              voiceId,
              speed,
            });
          }
          if (!result.pcm16Base64) {
            if (result.cancelled === true || kokoroVerifiedWorking) {
              if (gen === activeSpeechGeneration) {
                wrappedCallbacks.onEnd();
              }
              return;
            }
            if (
              !playedAny &&
              !options.suppressSystemFallback &&
              gen === activeSpeechGeneration &&
              (!options.requireActiveSession ||
                (voiceState.active && voiceState.phase !== "hearing"))
            ) {
              speakWithSystemSynthesis(trimmed, speed, gen, wrappedCallbacks);
              return;
            }
            if (!playedAny && gen === activeSpeechGeneration) {
              wrappedCallbacks.onEnd();
              return;
            }
            continue;
          }
          kokoroVerifiedWorking = true;
          if (!started) {
            started = true;
            wrappedCallbacks.onStart();
          }
          const played = await playPcm16Buffer(result.pcm16Base64, result.sampleRate, gen);
          if (played) {
            playedAny = true;
          }
          if (!played || gen !== activeSpeechGeneration) {
            if (
              !played &&
              !playedAny &&
              !options.suppressSystemFallback &&
              !kokoroVerifiedWorking &&
              gen === activeSpeechGeneration
            ) {
              speakWithSystemSynthesis(trimmed, speed, gen, wrappedCallbacks);
              return;
            }
            if (gen === activeSpeechGeneration) {
              wrappedCallbacks.onEnd();
            }
            return;
          }
        }
        if (gen === activeSpeechGeneration) {
          wrappedCallbacks.onEnd();
        }
      } catch {
        if (gen !== activeSpeechGeneration) return;
        if (!playedAny && !options.suppressSystemFallback && !kokoroVerifiedWorking) {
          speakWithSystemSynthesis(trimmed, speed, gen, wrappedCallbacks);
        } else {
          wrappedCallbacks.onEnd();
        }
      }
    })();
    return;
  }

  notifyDesktopSpeechCancel();
  speakWithSystemSynthesis(trimmed, speed, gen, wrappedCallbacks);
}

/** Audition a HALO voice configuration from the Control Center. */
export function previewHaloVoice(
  text: string,
  options: HaloSpeechOutputOptions,
  callbacks?: { readonly onStart?: () => void; readonly onEnd?: () => void },
): void {
  speakConcise(
    text,
    {
      onStart: () => callbacks?.onStart?.(),
      onEnd: () => callbacks?.onEnd?.(),
    },
    options,
  );
}

const PRE_ROLL_CHUNKS = 3; // ~600 ms @ 16 kHz (3200 samples = 200 ms per chunk)
export const SILENCE_END_MS = 650;
export const SHORT_COMMAND_SILENCE_END_MS = 550;
const SHORT_COMMAND_VOICED_THRESHOLD_MS = 1_500;
const MAX_UTTERANCE_MS = 25_000;
export const MIN_VOICED_MS = 200;
export const MIN_VOICED_FRAMES = 3;
const SPEECH_ONSET_FRAMES = 2;
const POST_TTS_GUARD_MS = 400;
export const BARGE_IN_LEVEL_THRESHOLD = 0.42;
export const BARGE_IN_ONSET_FRAMES = 8;
export const BARGE_IN_TTS_GRACE_MS = 400;
export const WORKLET_FLUSH_TIMEOUT_MS = 120;
export const MAX_STT_RETRIES = 2;
export const STT_RETRY_BASE_MS = 400;
export const MAX_MIC_RECOVERY_ATTEMPTS = 2;
export const MIC_RECOVERY_BASE_MS = 600;
const DEVICE_CHANGE_DEBOUNCE_MS = 400;
const RUNNING_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
/** Maximum TTL (< 8s) for speculatively pre-captured live screen context snapshots. */
export const LIVE_CONTEXT_TTL_MS = 7_500;
/** Bounded wait (ms) when a speculative prefetch started during speech is still settling. */
export const LIVE_CONTEXT_AWAIT_BUDGET_MS = 150;
/** Minimum cooldown (ms) between spoken micro-feedback cues so rapid commands never stutter. */
export const MICRO_FEEDBACK_COOLDOWN_MS = 1_500;
/** Maximum length (chars) of a spoken micro-feedback cue. */
export const MICRO_FEEDBACK_MAX_CHARS = 48;

const MICRO_FEEDBACK_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/u;
const MICRO_FEEDBACK_LONG_DIGITS_RE = /(?:\+?\d[\d\s().-]{6,}\d|\b\d{4,}\b)/u;
const MICRO_FEEDBACK_URL_RE = /https?:\/\/\S+/iu;
const MICRO_FEEDBACK_SECRET_RE =
  /\b(?:(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza)[-_A-Za-z0-9]{6,}|eyJ[A-Za-z0-9_-]{8,})\b/u;
const MICRO_FEEDBACK_SENSITIVE_QUERY_RE =
  /[?&](?:token|key|secret|auth|password|passcode|code|session)=/iu;
const MICRO_FEEDBACK_USER_PATH_RE = /(?:\/Users\/|\/home\/|C:\\Users\\)\S+/iu;

function hasSensitiveMicroFeedbackContent(text: string): boolean {
  return (
    MICRO_FEEDBACK_EMAIL_RE.test(text) ||
    MICRO_FEEDBACK_LONG_DIGITS_RE.test(text) ||
    MICRO_FEEDBACK_URL_RE.test(text) ||
    MICRO_FEEDBACK_SECRET_RE.test(text) ||
    MICRO_FEEDBACK_SENSITIVE_QUERY_RE.test(text) ||
    MICRO_FEEDBACK_USER_PATH_RE.test(text)
  );
}

/**
 * Cleans a HUD micro-feedback cue into a short (<= 48 chars), natural spoken cue
 * with no trailing ellipsis, decorative quotes, or accidental PII/secrets.
 */
export function formatSpokenMicroFeedback(rawCue: string | null | undefined): string | null {
  if (!rawCue) return null;
  const normalized = rawCue.replace(/\s+/gu, " ").trim();
  if (!normalized) return null;

  if (hasSensitiveMicroFeedbackContent(normalized)) {
    const clickMatch = normalized.match(/^(Double-clicking|Right-clicking|Clicking)\b/iu);
    if (clickMatch) {
      return `${clickMatch[1]!} that`;
    }
    if (/^Opening\b/iu.test(normalized)) {
      return "Opening that";
    }
    return "On it";
  }

  let cleaned = normalized
    .replace(/["“”]/gu, "")
    .replace(/(^|\s)'|'(\s|$)/gu, "$1$2")
    .replace(/\s+/gu, " ")
    .replace(/(?:\.{2,}|…)+$/gu, "")
    .replace(/[,;:\-\s]+$/gu, "")
    .trim();

  if (!cleaned) return null;

  if (cleaned.length > MICRO_FEEDBACK_MAX_CHARS) {
    const slice = cleaned.slice(0, MICRO_FEEDBACK_MAX_CHARS);
    const nextChar = cleaned[MICRO_FEEDBACK_MAX_CHARS];
    if (nextChar && !/\s/u.test(nextChar)) {
      const lastSpace = slice.lastIndexOf(" ");
      cleaned = lastSpace >= 12 ? slice.slice(0, lastSpace) : slice;
    } else {
      cleaned = slice;
    }
    cleaned = cleaned
      .replace(/(?:\.{2,}|…)+$/gu, "")
      .replace(/[,;:\-.\s]+$/gu, "")
      .trim();
  }

  return cleaned.length > 0 ? cleaned : null;
}

export type HaloLiveContextPrefetcher = (
  envId: EnvironmentId,
  signal: AbortSignal,
) => Promise<HaloLiveScreenContext | null>;

export interface HaloVoiceReflexExecutionResult {
  readonly ok: boolean;
  readonly summary?: string | undefined;
  readonly ms?: number | undefined;
  readonly blockedReason?: string | undefined;
  readonly fallbackToAgent?: boolean | undefined;
}

export type HaloVoiceReflexExecutor = (
  envId: EnvironmentId,
  reflex: HaloVoiceReflex,
) => Promise<HaloVoiceReflexExecutionResult | null>;

export interface HaloVoiceSessionOptions {
  /**
   * Injectable speculative live-screen-context prefetcher triggered on `onSpeechStart`
   * while the user is still speaking. Phase 2 unification wires the server live-context RPC here.
   */
  readonly prefetchLiveContext?: HaloLiveContextPrefetcher | undefined;
  /**
   * Injectable zero-LLM voice reflex executor (Phase 2 unification wires server-guarded
   * click/type/key execution here). When omitted or returning fallback, turns dispatch normally.
   */
  readonly executeReflex?: HaloVoiceReflexExecutor | undefined;
  /** Optional TTL override for cached live screen context (strictly clamped to < 8_000 ms). */
  readonly liveContextTtlMs?: number | undefined;
  /**
   * Opt-in spoken Kokoro micro-feedback cues when a local procedure, voice reflex, or agent turn
   * begins acting. Defaults to `false` unless enabled here or in `HaloSettings.spokenMicroFeedback`.
   */
  readonly spokenMicroFeedback?: boolean | undefined;
}

export interface HaloLiveContextCache {
  readonly prefetch: (envId: EnvironmentId) => void;
  readonly consumeFresh: (envId: EnvironmentId) => Promise<HaloLiveScreenContext | null>;
  readonly getCached: (envId: EnvironmentId) => HaloLiveScreenContext | null;
  readonly clear: () => void;
}

/**
 * Short-TTL (< 8s) speculative screen-context cache triggered on `onSpeechStart`.
 * Runs non-blocking in the background while the user speaks so `buildHaloVoicePrompt`
 * receives fresh screen context immediately at utterance dispatch without extra round-trips.
 */
export function createHaloLiveContextCache(deps: {
  readonly getPrefetcher: () => HaloLiveContextPrefetcher | undefined;
  readonly ttlMs?: number | undefined;
  readonly awaitBudgetMs?: number | undefined;
  readonly now?: () => number;
  readonly setTimeoutFn?: typeof globalThis.setTimeout;
  readonly clearTimeoutFn?: typeof globalThis.clearTimeout;
}): HaloLiveContextCache {
  const nowFn = deps.now ?? Date.now;
  const setTimer = deps.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimer = deps.clearTimeoutFn ?? globalThis.clearTimeout;
  const effectiveTtlMs = Math.min(7_999, Math.max(500, deps.ttlMs ?? LIVE_CONTEXT_TTL_MS));
  const awaitBudgetMs = Math.min(
    500,
    Math.max(0, deps.awaitBudgetMs ?? LIVE_CONTEXT_AWAIT_BUDGET_MS),
  );

  let cached: {
    readonly envId: EnvironmentId;
    readonly context: HaloLiveScreenContext;
    readonly storedAt: number;
  } | null = null;

  let inflight: {
    readonly envId: EnvironmentId;
    readonly abort: AbortController;
    readonly promise: Promise<HaloLiveScreenContext | null>;
  } | null = null;

  const isFresh = (
    entry: {
      readonly envId: EnvironmentId;
      readonly context: HaloLiveScreenContext;
      readonly storedAt: number;
    } | null,
    envId: EnvironmentId,
  ): boolean => {
    if (!entry || entry.envId !== envId) return false;
    const now = nowFn();
    if (now - entry.storedAt >= effectiveTtlMs) return false;
    if (
      entry.context.capturedAt !== undefined &&
      Number.isFinite(entry.context.capturedAt) &&
      now - entry.context.capturedAt >= effectiveTtlMs
    ) {
      return false;
    }
    return true;
  };

  const abortInflight = () => {
    if (!inflight) return;
    const current = inflight;
    inflight = null;
    current.abort.abort();
  };

  return {
    prefetch(envId: EnvironmentId) {
      const prefetcher = deps.getPrefetcher();
      if (!prefetcher) return;
      // Avoid duplicate concurrent prefetches for the same environment.
      if (inflight && inflight.envId === envId) return;
      abortInflight();
      const abort = new AbortController();
      let rawPromise: Promise<HaloLiveScreenContext | null>;
      try {
        rawPromise = Promise.resolve(prefetcher(envId, abort.signal));
      } catch {
        rawPromise = Promise.resolve(null);
      }
      const pending = rawPromise
        .then((result) => {
          if (abort.signal.aborted || !result) return null;
          const stamped: HaloLiveScreenContext = {
            ...result,
            capturedAt: result.capturedAt ?? nowFn(),
          };
          cached = { envId, context: stamped, storedAt: nowFn() };
          return stamped;
        })
        .catch(() => null)
        .finally(() => {
          if (inflight?.abort === abort) {
            inflight = null;
          }
        });
      inflight = { envId, abort, promise: pending };
    },
    getCached(envId: EnvironmentId) {
      const entry = cached;
      if (!entry || !isFresh(entry, envId)) {
        if (entry && entry.envId === envId) {
          cached = null;
        }
        return null;
      }
      return entry.context;
    },
    async consumeFresh(envId: EnvironmentId) {
      if (inflight && inflight.envId === envId && awaitBudgetMs > 0) {
        const pendingPromise = inflight.promise;
        let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
        await Promise.race([
          pendingPromise,
          new Promise<null>((resolve) => {
            timer = setTimer(() => resolve(null), awaitBudgetMs);
          }),
        ]);
        if (timer !== undefined) {
          clearTimer(timer);
        }
      }
      const entry = cached;
      if (!entry || !isFresh(entry, envId)) {
        cached = null;
        return null;
      }
      cached = null;
      return entry.context;
    },
    clear() {
      abortInflight();
      cached = null;
    },
  };
}

export interface CapturedVoiceUtterance {
  readonly chunks: Float32Array[];
  readonly speechStartedAt: number;
  readonly voicedMs: number;
}

export type HaloWorkletMessage = Float32Array | number | "stopped" | "limit" | "flushed";

export interface HaloVadControllerDeps {
  readonly isMuted: () => boolean;
  readonly isSpeaking: () => boolean;
  readonly isBargeInEnabled?: () => boolean;
  readonly getSpeakCooldownUntil: () => number;
  readonly onBargeIn: () => void;
  readonly onFlushWorklet: () => void;
  readonly onPhaseUpdate: (patch: Partial<HaloVoiceState>) => void;
  readonly onUtterance: (utterance: CapturedVoiceUtterance) => void;
  readonly onSpeechStart?: (
    speechStartedAt: number,
    preRollChunks: readonly Float32Array[],
  ) => void;
  readonly onSpeechChunk?: (chunk: Float32Array) => void;
  readonly onSpeechDiscarded?: () => void;
  readonly now?: () => number;
  readonly setTimeoutFn?: typeof globalThis.setTimeout;
  readonly clearTimeoutFn?: typeof globalThis.clearTimeout;
}

/**
 * Deterministic VAD controller supporting:
 * - Zero-echo full-duplex barge-in with adaptive TTS echo-floor tracking
 * - Voiced-duration gating (`lastVoiceAt - speechStartedAt >= MIN_VOICED_MS`) to reject clicks/coughs
 * - Adaptive endpointing (550ms for short commands, 650ms for longer utterances)
 * - Streaming audio chunk forwarding (`onSpeechStart` / `onSpeechChunk`) for live STT partials
 * - Worklet tail-flushing (`"flush"` / `"flushed"`) so short commands never lose trailing audio
 */
export function createHaloVadController(deps: HaloVadControllerDeps): {
  readonly handleMessage: (data: HaloWorkletMessage) => void;
  readonly dispose: () => void;
} {
  const nowFn = deps.now ?? Date.now;
  const setTimer = deps.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimer = deps.clearTimeoutFn ?? globalThis.clearTimeout;

  const preRoll: Float32Array[] = [];
  let speechChunks: Float32Array[] = [];
  let inSpeech = false;
  let onsetFrames = 0;
  let voicedFrames = 0;
  let bargeInFrames = 0;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let noiseFloor = 0.025;
  let ttsEchoFloor = 0.04;
  let speakingSinceAt: number | null = null;
  let lastLevelEmitAt = 0;

  let pendingFlush: {
    readonly chunks: Float32Array[];
    readonly speechStartedAt: number;
    readonly voicedMs: number;
    readonly voicedFrames: number;
    timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  } | null = null;

  const finalizePendingFlush = () => {
    const active = pendingFlush;
    if (!active) return;
    pendingFlush = null;
    if (active.timer !== undefined) {
      clearTimer(active.timer);
      active.timer = undefined;
    }
    if (
      active.voicedMs >= MIN_VOICED_MS &&
      active.voicedFrames >= MIN_VOICED_FRAMES &&
      active.chunks.length > 0
    ) {
      deps.onUtterance({
        chunks: active.chunks,
        speechStartedAt: active.speechStartedAt,
        voicedMs: active.voicedMs,
      });
    } else {
      deps.onSpeechDiscarded?.();
      deps.onPhaseUpdate({
        phase: deps.isMuted() ? "muted" : "listening",
        level: 0,
        detail: deps.isMuted() ? "Microphone muted" : "Listening — just speak",
      });
    }
  };

  const resetActiveCapture = () => {
    const wasActive = inSpeech || pendingFlush !== null;
    inSpeech = false;
    onsetFrames = 0;
    voicedFrames = 0;
    bargeInFrames = 0;
    speechChunks = [];
    preRoll.length = 0;
    if (pendingFlush) {
      if (pendingFlush.timer !== undefined) clearTimer(pendingFlush.timer);
      pendingFlush = null;
    }
    if (wasActive) {
      deps.onSpeechDiscarded?.();
    }
  };

  return {
    handleMessage(data: HaloWorkletMessage) {
      if (data === "stopped" || data === "limit") return;
      if (data === "flushed") {
        finalizePendingFlush();
        return;
      }

      const now = nowFn();
      const muted = deps.isMuted();

      if (typeof data === "number") {
        if (muted) {
          resetActiveCapture();
          return;
        }

        const speakingOrCooldown = deps.isSpeaking() || now < deps.getSpeakCooldownUntil();
        if (speakingOrCooldown) {
          if (speakingSinceAt === null) {
            speakingSinceAt = now;
          }
          if (inSpeech) {
            inSpeech = false;
            onsetFrames = 0;
            voicedFrames = 0;
            speechChunks = [];
            deps.onSpeechDiscarded?.();
          }
          // During the initial TTS echo-calibration grace window, let hardware/browser AEC
          // converge and measure actual speaker leakage without self-interrupting on the first word.
          if (now - speakingSinceAt < BARGE_IN_TTS_GRACE_MS) {
            bargeInFrames = 0;
            ttsEchoFloor = Math.max(ttsEchoFloor * 0.9, Math.min(data, 0.5));
            return;
          }
          // Adaptive echo-floor tracking during TTS playback prevents macOS speakers, mouse clicks,
          // typing, and brief background sounds from cutting off speech while still allowing
          // deliberate, sustained loud human barge-in.
          const bargeAllowed = deps.isBargeInEnabled ? deps.isBargeInEnabled() : true;
          const bargeThreshold = Math.min(
            0.75,
            Math.max(BARGE_IN_LEVEL_THRESHOLD, noiseFloor * 3.5, ttsEchoFloor * 1.75),
          );
          if (bargeAllowed && data >= bargeThreshold) {
            bargeInFrames += 1;
            if (bargeInFrames >= BARGE_IN_ONSET_FRAMES) {
              bargeInFrames = 0;
              ttsEchoFloor = 0.04;
              speakingSinceAt = null;
              deps.onBargeIn();
              inSpeech = true;
              speechStartedAt = now;
              lastVoiceAt = now;
              voicedFrames = BARGE_IN_ONSET_FRAMES;
              // Never prepend audio recorded during TTS playback — start cleanly from
              // post-barge-in user speech so spoken prompts never contaminate STT.
              speechChunks = [];
              preRoll.length = 0;
              deps.onSpeechStart?.(now, []);
              deps.onPhaseUpdate({
                phase: "hearing",
                level: data,
                detail: "Hearing you…",
                error: null,
              });
            }
          } else {
            bargeInFrames = 0;
            ttsEchoFloor = ttsEchoFloor * 0.88 + Math.min(data, 0.5) * 0.12;
          }
          return;
        }

        speakingSinceAt = null;
        bargeInFrames = 0;
        ttsEchoFloor = 0.04;

        const threshold = Math.max(0.085, Math.min(0.28, noiseFloor * 2.5));
        const isSpeechLevel = data >= threshold;

        if (!inSpeech) {
          noiseFloor = noiseFloor * 0.96 + Math.min(data, 0.12) * 0.04;
          if (isSpeechLevel) {
            onsetFrames += 1;
            if (onsetFrames >= SPEECH_ONSET_FRAMES) {
              if (pendingFlush) finalizePendingFlush();
              inSpeech = true;
              speechStartedAt = now;
              lastVoiceAt = now;
              voicedFrames = onsetFrames;
              const initialPreRoll = [...preRoll];
              speechChunks = [...initialPreRoll];
              preRoll.length = 0;
              deps.onSpeechStart?.(now, initialPreRoll);
              deps.onPhaseUpdate({
                phase: "hearing",
                level: data,
                detail: "Hearing you…",
                error: null,
              });
            }
          } else {
            onsetFrames = 0;
          }
        } else {
          if (isSpeechLevel) {
            lastVoiceAt = now;
            voicedFrames += 1;
          }
          if (now - lastLevelEmitAt >= 110) {
            lastLevelEmitAt = now;
            deps.onPhaseUpdate({ level: data });
          }
          const elapsed = now - speechStartedAt;
          const voicedMs = Math.max(0, lastVoiceAt - speechStartedAt);
          const silentFor = now - lastVoiceAt;
          const effectiveSilenceMs =
            voicedMs < SHORT_COMMAND_VOICED_THRESHOLD_MS
              ? SHORT_COMMAND_SILENCE_END_MS
              : SILENCE_END_MS;
          if (silentFor >= effectiveSilenceMs || elapsed >= MAX_UTTERANCE_MS) {
            inSpeech = false;
            onsetFrames = 0;
            const captured = speechChunks;
            const startedAt = speechStartedAt;
            const capturedVoicedFrames = voicedFrames;
            voicedFrames = 0;
            speechChunks = [];
            if (voicedMs >= MIN_VOICED_MS && capturedVoicedFrames >= MIN_VOICED_FRAMES) {
              pendingFlush = {
                chunks: captured,
                speechStartedAt: startedAt,
                voicedMs,
                voicedFrames: capturedVoicedFrames,
                timer: setTimer(() => finalizePendingFlush(), WORKLET_FLUSH_TIMEOUT_MS),
              };
              deps.onFlushWorklet();
            } else {
              deps.onSpeechDiscarded?.();
              deps.onPhaseUpdate({
                phase: "listening",
                level: 0,
                detail: "Listening — just speak",
              });
            }
          }
        }
        return;
      }

      // Float32 PCM chunk (up to 8000 samples = 0.5 s @ 16 kHz, or partial tail on flush)
      if (muted) {
        preRoll.length = 0;
        return;
      }
      if (pendingFlush) {
        pendingFlush.chunks.push(data);
        deps.onSpeechChunk?.(data);
        return;
      }
      const speakingOrCooldown = deps.isSpeaking() || now < deps.getSpeakCooldownUntil();
      if (speakingOrCooldown) {
        // Discard PCM frames captured during TTS playback so echo never leaks into STT.
        preRoll.length = 0;
        return;
      }
      if (inSpeech) {
        speechChunks.push(data);
        deps.onSpeechChunk?.(data);
      } else {
        preRoll.push(data);
        if (preRoll.length > PRE_ROLL_CHUNKS) {
          preRoll.shift();
        }
      }
    },
    dispose() {
      resetActiveCapture();
    },
  };
}

/**
 * Leader-only hands-free Skydive voice controller for HALO
 *
 * When HALO is armed, automatically:
 * 1. Displays the floating non-focus-stealing Skydive HUD pill on the primary display.
 * 2. Ensures Workshop's on-device Whisper speech model is ready (auto-downloading on first use).
 * 3. Runs continuous hands-free VAD on the Mac microphone.
 * 4. Dispatches spoken commands directly to a dedicated background HALO agent thread.
 * 5. Handles hands-free voice approvals ("Approve" / "Cancel") and voice stop ("Stop HALO").
 * 6. Speaks concise agent replies & approval prompts back aloud via native macOS TTS.
 */
export function useHaloVoiceSession(
  isLeader: boolean,
  options: HaloVoiceSessionOptions = {},
): void {
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const preparedOption = usePreparedConnection(environmentId);
  const prepared = Option.getOrNull(preparedOption);
  const environment = useEnvironment(environmentId);
  const haloState = useHaloState();
  const voice = useHaloVoiceState();
  const clientSettings = useClientSettings();
  const defaultModelSelection = usePrimarySettings((settings) => settings.defaultModelSelection);

  const sessionThreadRef = voice.sessionThreadRef;
  const threadProjection = useThreadProjection(sessionThreadRef);

  const haloArmed = isLeader && environmentId !== null && haloState.armed;
  const mutedRef = useRef(voice.muted);
  const haloStateRef = useRef(haloState);
  const sessionThreadRefCurrent = useRef<ScopedThreadRef | null>(sessionThreadRef);
  const sessionModelKeyRef = useRef<string | null>(null);
  const threadCreatedRef = useRef(false);

  const defaultPrefetchLiveContext = useCallback<HaloLiveContextPrefetcher>(
    async (envId) => {
      const snap = haloStateRef.current;
      if (!snap.armed || snap.pendingApprovals.length > 0) {
        return null;
      }
      const result = await runAtomCommand(
        registry,
        haloLiveContextCommand,
        { environmentId: envId, input: {} },
        { reportFailure: false, reportDefect: false },
      );
      return result && result._tag === "Success" ? result.value : null;
    },
    [registry],
  );

  const defaultExecuteReflex = useCallback<HaloVoiceReflexExecutor>(
    async (envId, reflex) => {
      const procedure: HaloLocalProcedureInput =
        reflex.kind === "click_label"
          ? {
              kind: "click_label",
              name: reflex.label,
              button: reflex.button,
              count: reflex.count,
            }
          : reflex.kind === "type_text"
            ? { kind: "type_text", text: reflex.text }
            : { kind: "press_key", combo: reflex.combo };
      const result = await runAtomCommand(
        registry,
        haloRunLocalProcedureCommand,
        { environmentId: envId, input: procedure },
        { reportFailure: false, reportDefect: false },
      );
      if (result && result._tag === "Success") {
        return {
          ok: result.value.ok,
          summary: result.value.summary,
          ms: result.value.ms,
        };
      }
      const errStr = result && result._tag === "Failure" ? String(result.cause ?? "") : "";
      if (
        /guard_refused|Incognito Shield|hands-off|locked|approval_denied|approval_expired/i.test(
          errStr,
        )
      ) {
        return {
          ok: false,
          blockedReason: /Incognito Shield/i.test(errStr)
            ? "Blocked by Incognito Shield."
            : /approval_denied|approval_expired/i.test(errStr)
              ? "Canceled."
              : "Blocked by HALO safety policy.",
        };
      }
      return { ok: false };
    },
    [registry],
  );

  const effectivePrefetchLiveContext = options.prefetchLiveContext ?? defaultPrefetchLiveContext;
  const effectiveExecuteReflex = options.executeReflex ?? defaultExecuteReflex;

  const prefetchLiveContextRef = useRef<HaloLiveContextPrefetcher | undefined>(
    effectivePrefetchLiveContext,
  );
  const executeReflexRef = useRef<HaloVoiceReflexExecutor | undefined>(effectiveExecuteReflex);
  const spokenMicroFeedbackOptionRef = useRef<boolean | undefined>(options.spokenMicroFeedback);
  useEffect(() => {
    prefetchLiveContextRef.current = effectivePrefetchLiveContext;
  }, [effectivePrefetchLiveContext]);
  useEffect(() => {
    executeReflexRef.current = effectiveExecuteReflex;
  }, [effectiveExecuteReflex]);
  useEffect(() => {
    spokenMicroFeedbackOptionRef.current = options.spokenMicroFeedback;
  }, [options.spokenMicroFeedback]);

  const liveContextCacheRef = useRef<HaloLiveContextCache | null>(null);
  useEffect(() => {
    const cache = createHaloLiveContextCache({
      getPrefetcher: () => prefetchLiveContextRef.current,
      ttlMs: options.liveContextTtlMs,
    });
    liveContextCacheRef.current = cache;
    return () => {
      cache.clear();
      if (liveContextCacheRef.current === cache) {
        liveContextCacheRef.current = null;
      }
    };
  }, [options.liveContextTtlMs]);

  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });

  const speakingRef = useRef(false);
  const primarySpeakingRef = useRef(false);
  const microFeedbackSpeakingRef = useRef(false);
  const lastMicroFeedbackAtRef = useRef<number | null>(null);

  useEffect(() => {
    mutedRef.current = voice.muted;
    if (voice.muted && microFeedbackSpeakingRef.current) {
      cancelHaloSpeechOutput();
    }
  }, [voice.muted]);

  useEffect(() => {
    haloStateRef.current = haloState;
  }, [haloState]);

  useEffect(() => {
    sessionThreadRefCurrent.current = sessionThreadRef;
  }, [sessionThreadRef]);

  const lastUserPromptRef = useRef<string | null>(null);
  const activeToolLabelRef = useRef<string | null>(null);
  const speechQueueRef = useRef<string[]>([]);
  const receiptTimerRef = useRef<number | null>(null);
  const speakCooldownUntilRef = useRef(0);
  const spokenMessageIdsRef = useRef<Set<string>>(new Set());
  const spokenCharCountByMessageIdRef = useRef<Map<string, number>>(new Map());
  const spokenApprovalIdsRef = useRef<Set<string>>(new Set());
  const activeApprovalIdRef = useRef<string | null>(null);
  const activeApprovalSinceRef = useRef<number>(0);
  const handledFailedRunIdsRef = useRef<Set<string>>(new Set());

  const showReceipt = useCallback((receipt: string) => {
    if (receiptTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(receiptTimerRef.current);
      receiptTimerRef.current = null;
    }
    updateVoiceState({ receipt });
    if (typeof window !== "undefined") {
      receiptTimerRef.current = window.setTimeout(() => {
        receiptTimerRef.current = null;
        updateVoiceState({ receipt: null });
      }, 4_500);
    }
  }, []);

  useEffect(
    () => () => {
      if (receiptTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(receiptTimerRef.current);
        receiptTimerRef.current = null;
      }
    },
    [],
  );
  const wasArmedRef = useRef(false);
  const turnRunningRef = useRef(false);
  const dispatchChainRef = useRef<Promise<void>>(Promise.resolve());
  const speechSettingsRef = useRef({
    speechLanguage: clientSettings.speechLanguage,
    speechTranslateToEnglish: clientSettings.speechTranslateToEnglish,
    speechCustomWords: clientSettings.speechCustomWords,
    speechRemoveFillerWords: clientSettings.speechRemoveFillerWords,
    speechSilenceFiltering: clientSettings.speechSilenceFiltering,
  });

  useEffect(() => {
    speechSettingsRef.current = {
      speechLanguage: clientSettings.speechLanguage,
      speechTranslateToEnglish: clientSettings.speechTranslateToEnglish,
      speechCustomWords: clientSettings.speechCustomWords,
      speechRemoveFillerWords: clientSettings.speechRemoveFillerWords,
      speechSilenceFiltering: clientSettings.speechSilenceFiltering,
    };
  }, [
    clientSettings.speechCustomWords,
    clientSettings.speechLanguage,
    clientSettings.speechRemoveFillerWords,
    clientSettings.speechSilenceFiltering,
    clientSettings.speechTranslateToEnglish,
  ]);

  // Reset the reaction-time window whenever the active approval ID changes (e.g. when
  // pendingApprovals[1] shifts into slot [0] after [0] resolves) so an utterance spoken
  // before the new prompt became active can NEVER auto-approve it.
  const activePendingApproval = haloState.pendingApprovals[0] ?? null;
  useEffect(() => {
    if (!activePendingApproval) {
      activeApprovalIdRef.current = null;
      activeApprovalSinceRef.current = 0;
      return;
    }
    if (microFeedbackSpeakingRef.current) {
      cancelHaloSpeechOutput();
    }
    if (activeApprovalIdRef.current !== activePendingApproval.id) {
      activeApprovalIdRef.current = activePendingApproval.id;
      activeApprovalSinceRef.current = Math.max(activePendingApproval.createdAt, Date.now());
    }
  }, [activePendingApproval]);

  const pushHud = useCallback(
    (payload: {
      readonly visible: boolean;
      readonly phase: HaloHudPhase;
      readonly level?: number;
      readonly outputLevel?: number;
      readonly transcript?: string | null;
      readonly detail?: string | null;
      readonly receipt?: string | null;
      readonly muted?: boolean;
    }) => {
      const desktopHalo = typeof window !== "undefined" ? window.desktopBridge?.halo : undefined;
      if (!desktopHalo) return;
      void desktopHalo
        .pushOverlayEvent({
          type: "hud.state",
          visible: payload.visible,
          phase: payload.phase,
          ...(payload.level !== undefined ? { level: payload.level } : {}),
          ...(payload.outputLevel !== undefined ? { outputLevel: payload.outputLevel } : {}),
          ...(payload.transcript ? { transcript: payload.transcript } : {}),
          ...(payload.detail ? { detail: payload.detail } : {}),
          ...(payload.receipt ? { receipt: payload.receipt } : {}),
          ...(payload.muted !== undefined ? { muted: payload.muted } : {}),
        })
        .catch(() => undefined);
    },
    [],
  );

  // Keep the floating desktop HUD pill synced with voice & HALO state.
  useEffect(() => {
    if (!isLeader) return;
    if (!haloArmed) {
      pushHud({ visible: false, phase: "muted", muted: false });
      return;
    }
    const pendingApproval = haloState.pendingApprovals[0] ?? null;
    const derivedPhase: HaloHudPhase =
      pendingApproval !== null
        ? "awaiting_approval"
        : voice.muted
          ? "muted"
          : haloState.status === "acting" && voice.phase !== "hearing" && voice.phase !== "speaking"
            ? "acting"
            : voice.phase;

    const derivedDetail =
      pendingApproval !== null
        ? `${pendingApproval.summary} — say "Approve" or "Cancel"`
        : haloState.status === "acting" && haloState.lease?.app
          ? `Controlling ${haloState.lease.app}`
          : voice.detail;

    pushHud({
      visible: true,
      phase: derivedPhase,
      level: voice.level,
      outputLevel: voice.outputLevel,
      transcript: voice.transcript,
      detail: derivedDetail,
      receipt: voice.receipt,
      muted: voice.muted,
    });
  }, [
    haloArmed,
    haloState.lease?.app,
    haloState.pendingApprovals,
    haloState.status,
    isLeader,
    pushHud,
    voice.detail,
    voice.level,
    voice.muted,
    voice.outputLevel,
    voice.phase,
    voice.receipt,
    voice.transcript,
  ]);

  const getWorkingStatusDetail = useCallback((): string => {
    const snap = haloStateRef.current;
    if (snap.status === "acting" && snap.lease?.app) {
      return `Controlling ${snap.lease.app}`;
    }
    if (activeToolLabelRef.current) {
      return `${activeToolLabelRef.current}…`;
    }
    return "Working on your request…";
  }, []);

  const speakFeedback = useCallback(
    (rawText: string, options?: { readonly interrupt?: boolean }) => {
      const interrupt = options?.interrupt !== false;
      const spoken = formatTextForSpeech(rawText);
      if (!spoken) {
        if (!primarySpeakingRef.current && !turnRunningRef.current && haloStateRef.current.armed) {
          updateVoiceState({
            phase: mutedRef.current ? "muted" : "listening",
            level: 0,
            detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
          });
        }
        return;
      }

      const startSpeaking = (textToSpeak: string) => {
        const currentSettings = haloStateRef.current.settings;
        let ended = false;
        microFeedbackSpeakingRef.current = false;
        speakConcise(
          textToSpeak,
          {
            onStart: () => {
              primarySpeakingRef.current = true;
              speakingRef.current = true;
              updateVoiceState({ phase: "speaking", level: 0, detail: textToSpeak });
            },
            onEnd: () => {
              ended = true;
              const queuedNext = speechQueueRef.current.shift();
              if (queuedNext && haloStateRef.current.armed) {
                startSpeaking(queuedNext);
                return;
              }
              primarySpeakingRef.current = false;
              speakingRef.current = false;
              speakCooldownUntilRef.current = Date.now() + POST_TTS_GUARD_MS;
              if (!haloStateRef.current.armed) return;
              if (turnRunningRef.current && haloStateRef.current.pendingApprovals.length === 0) {
                updateVoiceState({
                  phase: haloStateRef.current.status === "acting" ? "acting" : "thinking",
                  level: 0,
                  detail: getWorkingStatusDetail(),
                });
              } else {
                updateVoiceState({
                  phase: mutedRef.current ? "muted" : "listening",
                  level: 0,
                  detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
                });
              }
            },
          },
          {
            voiceEngine: currentSettings.voiceEngine,
            voiceId: currentSettings.voiceId,
            voiceSpeed: currentSettings.voiceSpeed,
            requireActiveSession: true,
          },
        );
        if (!ended) {
          primarySpeakingRef.current = true;
        }
      };

      if (interrupt) {
        speechQueueRef.current.length = 0;
        startSpeaking(spoken);
        return;
      }

      if (primarySpeakingRef.current) {
        // Cap queued narration so speech never lags behind rapid tool steps.
        if (speechQueueRef.current.length >= 2) {
          speechQueueRef.current.shift();
        }
        speechQueueRef.current.push(spoken);
        return;
      }
      startSpeaking(spoken);
    },
    [getWorkingStatusDetail],
  );

  const speakMicroFeedback = useCallback((rawCue: string | null | undefined) => {
    const snap = haloStateRef.current;
    if (!snap.armed || mutedRef.current || snap.pendingApprovals.length > 0) {
      return;
    }
    if (primarySpeakingRef.current) {
      return;
    }
    const currentSettings = snap.settings;
    const enabled =
      spokenMicroFeedbackOptionRef.current ?? currentSettings.spokenMicroFeedback ?? false;
    if (!enabled || currentSettings.voiceEngine === "off") {
      return;
    }
    const cleaned = formatSpokenMicroFeedback(rawCue);
    if (!cleaned) {
      return;
    }
    const now = Date.now();
    if (
      lastMicroFeedbackAtRef.current !== null &&
      now - lastMicroFeedbackAtRef.current < MICRO_FEEDBACK_COOLDOWN_MS
    ) {
      return;
    }
    lastMicroFeedbackAtRef.current = now;

    let started = false;
    let ended = false;
    speakConcise(
      cleaned,
      {
        onStart: () => {
          started = true;
          microFeedbackSpeakingRef.current = true;
          speakingRef.current = true;
        },
        onEnd: () => {
          ended = true;
          microFeedbackSpeakingRef.current = false;
          if (started) {
            lastMicroFeedbackAtRef.current = Date.now();
          }
          if (!primarySpeakingRef.current) {
            speakingRef.current = false;
            if (started) {
              speakCooldownUntilRef.current = Date.now() + POST_TTS_GUARD_MS;
            }
          }
        },
      },
      {
        voiceEngine: currentSettings.voiceEngine,
        voiceId: currentSettings.voiceId,
        voiceSpeed: currentSettings.voiceSpeed,
        requireActiveSession: true,
        suppressSystemFallback: true,
        shouldContinue: () =>
          haloStateRef.current.armed &&
          !mutedRef.current &&
          haloStateRef.current.pendingApprovals.length === 0 &&
          !primarySpeakingRef.current &&
          voiceState.phase !== "hearing",
      },
    );
    if (!ended) {
      microFeedbackSpeakingRef.current = true;
    }
  }, []);

  // Speak approval prompts aloud once per approval ID so the user can respond hands-free.
  useEffect(() => {
    if (!haloArmed) return;
    const approval = haloState.pendingApprovals[0];
    if (!approval) return;
    if (spokenApprovalIdsRef.current.has(approval.id)) return;
    spokenApprovalIdsRef.current.add(approval.id);
    speakFeedback(`Approval needed: ${approval.summary}. Say approve or cancel.`, {
      interrupt: true,
    });
  }, [haloArmed, haloState.pendingApprovals, speakFeedback]);

  // Watch the background HALO voice session thread for turn completion, live tool activity,
  // failures, and concurrent spoken replies while the agent works.
  useEffect(() => {
    if (!haloArmed || !threadProjection) return;
    const runs = threadProjection.projection.runs;
    const activeRun = runs.findLast((run) => RUNNING_RUN_STATUSES.has(run.status));
    const isRunning = activeRun !== undefined;
    turnRunningRef.current = isRunning;

    const turnItems = threadProjection.projection.turnItems;
    if (isRunning) {
      let latestToolLabel: string | null = null;
      for (let i = turnItems.length - 1; i >= 0; i -= 1) {
        const item = turnItems[i];
        if (!item || item.runId !== activeRun.id) continue;
        if (item.type === "dynamic_tool") {
          latestToolLabel = describeHaloToolActivity(item.toolName);
          if (latestToolLabel) break;
        }
      }
      activeToolLabelRef.current = latestToolLabel;
    } else {
      activeToolLabelRef.current = null;
    }

    if (
      isRunning &&
      !primarySpeakingRef.current &&
      haloStateRef.current.pendingApprovals.length === 0
    ) {
      const workingDetail = getWorkingStatusDetail();
      if (
        voiceState.phase === "listening" ||
        voiceState.phase === "transcribing" ||
        voiceState.phase === "thinking" ||
        voiceState.phase === "acting"
      ) {
        const nextPhase = haloStateRef.current.status === "acting" ? "acting" : "thinking";
        if (voiceState.phase !== nextPhase || voiceState.detail !== workingDetail) {
          updateVoiceState({
            phase: nextPhase,
            detail: workingDetail,
          });
        }
      }
    }

    const messages = threadProjection.projection.messages;

    // Detect async provider-open or turn failures so the HUD never hangs and dead
    // threads are discarded before the user's next spoken request.
    if (!isRunning && runs.length > 0) {
      const latestRun = runs[runs.length - 1];
      if (
        latestRun &&
        latestRun.status === "failed" &&
        !handledFailedRunIdsRef.current.has(latestRun.id)
      ) {
        handledFailedRunIdsRef.current.add(latestRun.id);
        let failureMessage = "The agent could not complete your request.";
        for (let i = turnItems.length - 1; i >= 0; i -= 1) {
          const item = turnItems[i];
          if (item && item.runId === latestRun.id && item.type === "error") {
            const msg = item.failure.message.trim();
            if (msg) {
              failureMessage = msg;
              break;
            }
          }
        }
        const shortFailure = formatTextForSpeech(failureMessage, 140) || failureMessage;
        updateVoiceState({
          phase: "error",
          detail: shortFailure,
          error: failureMessage,
        });
        speakFeedback(`HALO hit an error: ${shortFailure}`, { interrupt: true });

        // If no assistant reply has ever succeeded on this thread, reset the session
        // reference so the next utterance starts a fresh clean thread.
        const hasAnyAssistantReply = messages.some(
          (msg) => msg.role === "assistant" && !msg.streaming && msg.text.trim().length > 0,
        );
        if (!hasAnyAssistantReply) {
          threadCreatedRef.current = false;
          sessionThreadRefCurrent.current = null;
          updateVoiceState({ sessionThreadRef: null });
        }
        return;
      }
    }

    // Speak interim assistant narration and streaming sentences concurrently while tools run,
    // advancing spoken offsets per message so completed replies never repeat spoken text.
    let handledAnyReply = false;
    for (const msg of messages) {
      if (!msg || msg.role !== "assistant") continue;
      if (spokenMessageIdsRef.current.has(msg.id)) continue;

      const spokenSoFar = spokenCharCountByMessageIdRef.current.get(msg.id) ?? 0;
      const extraction = extractSpeakableStreamingDelta(msg.text, spokenSoFar, msg.streaming);
      if (!msg.streaming) {
        spokenMessageIdsRef.current.add(msg.id);
      }
      if (!extraction) {
        if (msg.streaming) {
          handledAnyReply = true;
        }
        continue;
      }
      spokenCharCountByMessageIdRef.current.set(msg.id, extraction.nextSpokenLength);
      handledAnyReply = true;
      if (extraction.delta) {
        updateVoiceState({ transcript: formatTextForSpeech(extraction.delta, 120) });
        speakFeedback(extraction.delta, { interrupt: false });
      } else if (!isRunning && !primarySpeakingRef.current && speechQueueRef.current.length === 0) {
        updateVoiceState({
          phase: mutedRef.current ? "muted" : "listening",
          detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
        });
      }
    }

    if (
      !handledAnyReply &&
      !isRunning &&
      !primarySpeakingRef.current &&
      speechQueueRef.current.length === 0 &&
      haloStateRef.current.pendingApprovals.length === 0 &&
      (voiceState.phase === "thinking" ||
        voiceState.phase === "acting" ||
        voiceState.phase === "transcribing")
    ) {
      updateVoiceState({
        phase: mutedRef.current ? "muted" : "listening",
        detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
      });
    }
  }, [getWorkingStatusDetail, haloArmed, speakFeedback, threadProjection]);

  const resolveModelSelection = useCallback((): ModelSelection | null => {
    const serverProviders = environment?.serverConfig?.providers ?? [];
    const stickyByProvider = useComposerDraftStore.getState().stickyModelSelectionByProvider;
    return resolveHaloModelSelection({
      explicitSelection: haloStateRef.current.settings.modelSelection,
      defaultSelection: defaultModelSelection,
      serverProviders,
      stickyByProvider,
    });
  }, [defaultModelSelection, environment?.serverConfig?.providers]);

  const resolveProjectId = useCallback(
    async (envId: EnvironmentId): Promise<ProjectId | null> => {
      // Always prefer the guaranteed-existing scratch workspace for HALO desktop control
      // so stale/deleted user project roots never block provider session startup.
      const scratch = await openScratch({ environmentId: envId, input: {} });
      if (scratch._tag === "Success") {
        return scratch.value.id;
      }
      const project = readProjects().find((entry) => entry.environmentId === envId);
      if (project) {
        return project.id;
      }
      return null;
    },
    [openScratch],
  );

  const dispatchVoicePrompt = useCallback(
    (envId: EnvironmentId, text: string, initialCue?: string): Promise<void> => {
      const run = dispatchChainRef.current.then(async () => {
        if (!haloStateRef.current.armed) return;
        lastUserPromptRef.current = text;
        const immediateCue =
          initialCue ??
          formatHaloMicroFeedback(
            { kind: "prompt", text },
            liveContextCacheRef.current?.getCached(envId),
          ) ??
          "On it…";
        updateVoiceState({
          phase: "thinking",
          transcript: text,
          lastUserPrompt: text,
          detail: immediateCue,
          error: null,
        });
        if (!initialCue) {
          speakMicroFeedback(immediateCue);
        }

        const liveContext = (await liveContextCacheRef.current?.consumeFresh(envId)) ?? null;
        if (!haloStateRef.current.armed) return;
        if (!initialCue && liveContext?.app) {
          const contextCue = formatHaloMicroFeedback({ kind: "prompt", text }, liveContext);
          if (contextCue && contextCue !== immediateCue) {
            updateVoiceState({ detail: contextCue });
          }
        }

        const resolvedModelSelection = resolveModelSelection();
        if (!resolvedModelSelection) {
          const err = "No enabled AI provider found. Enable a provider in Settings.";
          updateVoiceState({ phase: "error", detail: err, error: err });
          speakFeedback(err);
          return;
        }
        const nextModelKey = `${resolvedModelSelection.instanceId}:${resolvedModelSelection.model}:${JSON.stringify(resolvedModelSelection.options ?? [])}`;
        const modelChanged =
          threadCreatedRef.current &&
          sessionThreadRefCurrent.current !== null &&
          sessionModelKeyRef.current !== null &&
          sessionModelKeyRef.current !== nextModelKey;
        if (modelChanged && sessionThreadRefCurrent.current) {
          const prevRef = sessionThreadRefCurrent.current;
          void stopThreadSession({
            environmentId: prevRef.environmentId,
            input: { threadId: prevRef.threadId },
          });
          threadCreatedRef.current = false;
          sessionThreadRefCurrent.current = null;
          sessionModelKeyRef.current = null;
          spokenMessageIdsRef.current.clear();
          spokenCharCountByMessageIdRef.current.clear();
          updateVoiceState({ sessionThreadRef: null });
        }

        const isFirstTurn = !threadCreatedRef.current || sessionThreadRefCurrent.current === null;
        const wasBusyBeforeDispatch = turnRunningRef.current;
        // HALO desktop GUI automation respects haloState.settings.approvalMode, while
        // voice-created coding threads fail closed to DEFAULT_RUNTIME_MODE ("approval-required").
        const runtimeMode = DEFAULT_RUNTIME_MODE;
        let targetThreadId: ThreadId;
        let bootstrapCreate:
          | {
              readonly projectId: ProjectId;
              readonly title: string;
              readonly modelSelection: ModelSelection;
              readonly runtimeMode: RuntimeMode;
              readonly interactionMode: "default";
              readonly branch: null;
              readonly worktreePath: null;
              readonly createdAt: string;
            }
          | undefined;

        if (isFirstTurn) {
          const projectId = await resolveProjectId(envId);
          if (!projectId) {
            const err = "Could not open a workspace for HALO";
            updateVoiceState({ phase: "error", detail: err, error: err });
            speakFeedback(err);
            return;
          }
          targetThreadId = newThreadId();
          bootstrapCreate = {
            projectId,
            title: "HALO Live Session",
            modelSelection: resolvedModelSelection,
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: new Date().toISOString(),
          };
        } else {
          targetThreadId = sessionThreadRefCurrent.current!.threadId;
        }

        if (wasBusyBeforeDispatch && !primarySpeakingRef.current) {
          speakFeedback("Got it.", { interrupt: false });
        }

        const promptText = buildHaloVoicePrompt(text, isFirstTurn, liveContext);
        const result = await startTurn({
          environmentId: envId,
          input: {
            threadId: targetThreadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: promptText,
              attachments: [],
            },
            modelSelection: resolvedModelSelection,
            runtimeMode,
            interactionMode: "default",
            dispatchMode: "auto",
            // Hands-free HALO voice commands run without a blocking consent modal,
            // so explicitly opt out of attaching personal memories on cloud turns.
            includeMemoryIds: [],
            ...(bootstrapCreate ? { bootstrap: { createThread: bootstrapCreate } } : {}),
          },
        });

        if (result._tag === "Failure") {
          const err = "Could not send voice command to the agent.";
          updateVoiceState({ phase: "error", detail: err, error: err });
          speakFeedback(err);
          return;
        }

        if (isFirstTurn) {
          const ref = scopeThreadRef(envId, targetThreadId);
          threadCreatedRef.current = true;
          sessionThreadRefCurrent.current = ref;
          sessionModelKeyRef.current = nextModelKey;
          updateVoiceState({ sessionThreadRef: ref });
        }
        turnRunningRef.current = true;
      });
      dispatchChainRef.current = run.catch(() => undefined);
      return run;
    },
    [
      resolveModelSelection,
      resolveProjectId,
      speakFeedback,
      speakMicroFeedback,
      startTurn,
      stopThreadSession,
    ],
  );

  const disarmAndStopAll = useCallback(
    async (envId: EnvironmentId, reason: string) => {
      cancelHaloSpeechOutput();
      speakingRef.current = false;
      primarySpeakingRef.current = false;
      microFeedbackSpeakingRef.current = false;
      const activeRef = sessionThreadRefCurrent.current;
      if (activeRef) {
        void stopThreadSession({
          environmentId: activeRef.environmentId,
          input: { threadId: activeRef.threadId },
        });
      }
      await runAtomCommand(
        registry,
        haloKillCommand,
        { environmentId: envId, input: { disarm: true, reason } },
        { reportFailure: false, reportDefect: false },
      );
    },
    [registry, stopThreadSession],
  );

  // Centralized emergency stop: whenever HALO disarms from ANY entry point
  // (⌘ Shift Esc, Ctrl+Alt+Esc, double-Escape, sidebar toggle, /halo page, HUD stop, or voice stop),
  // immediately cancel speech and stop the active HALO provider run.
  useEffect(() => {
    if (!isLeader) return;
    return registerHaloVoiceEmergencyStop(() => {
      cancelHaloSpeechOutput();
      speakingRef.current = false;
      turnRunningRef.current = false;
      const activeRef = sessionThreadRefCurrent.current;
      if (activeRef) {
        void stopThreadSession({
          environmentId: activeRef.environmentId,
          input: { threadId: activeRef.threadId },
        });
      }
    });
  }, [isLeader, stopThreadSession]);

  useEffect(() => {
    const previouslyArmed = wasArmedRef.current;
    wasArmedRef.current = haloArmed;
    if (previouslyArmed && !haloArmed) {
      cancelHaloSpeechOutput();
      speakingRef.current = false;
      primarySpeakingRef.current = false;
      microFeedbackSpeakingRef.current = false;
      turnRunningRef.current = false;
      const activeRef = sessionThreadRefCurrent.current;
      if (activeRef) {
        void stopThreadSession({
          environmentId: activeRef.environmentId,
          input: { threadId: activeRef.threadId },
        });
      }
    }
  }, [haloArmed, stopThreadSession]);

  // Keep speaking refs synchronously cleared whenever cancelHaloSpeechOutput() runs from any path.
  useEffect(
    () =>
      onHaloSpeechCancelled(() => {
        speechQueueRef.current.length = 0;
        speakingRef.current = false;
        primarySpeakingRef.current = false;
        microFeedbackSpeakingRef.current = false;
      }),
    [],
  );

  // Listen to floating HUD pill button clicks (Mute, Settings, Stop).
  useEffect(() => {
    if (!isLeader || environmentId === null || typeof window === "undefined") return;
    const desktopHalo = window.desktopBridge?.halo;
    if (!desktopHalo?.onHudAction) return;

    return desktopHalo.onHudAction((event: DesktopHaloHudActionEvent) => {
      if (event.action === "toggle-mute") {
        toggleHaloVoiceMute();
      } else if (event.action === "open-settings") {
        void navigate({ to: "/halo" });
      } else if (event.action === "disarm") {
        void disarmAndStopAll(environmentId, "hud_stop");
      }
    });
  }, [disarmAndStopAll, environmentId, isLeader, navigate]);

  // Listen for 1-click Saved Workflow triggers from the /halo Control Center.
  useEffect(() => {
    if (!isLeader || environmentId === null) return;
    const listener = (workflow: HaloWorkflow) => {
      if (!haloStateRef.current.armed) {
        updateVoiceState({
          detail: `Arm HALO first to run "${workflow.name}".`,
        });
        return;
      }
      showReceipt(`Workflow · ${workflow.name}`);
      void runAtomCommand(
        registry,
        haloSaveWorkflowCommand,
        {
          environmentId,
          input: {
            id: workflow.id,
            name: workflow.name,
            prompt: workflow.prompt,
            markRun: true,
          },
        },
        { reportFailure: false, reportDefect: false },
      );
      void dispatchVoicePrompt(environmentId, workflow.prompt);
    };
    workflowTriggerListeners.add(listener);
    return () => {
      workflowTriggerListeners.delete(listener);
    };
  }, [dispatchVoicePrompt, environmentId, isLeader, registry, showReceipt]);

  const handleTranscript = useCallback(
    async (envId: EnvironmentId, rawText: string, speechStartedAt = Date.now()) => {
      const snap = haloStateRef.current;
      if (!snap.armed) return;
      const pendingApproval = snap.pendingApprovals[0] ?? null;
      const effectiveApprovalCreatedAt = pendingApproval
        ? Math.max(
            pendingApproval.createdAt,
            activeApprovalIdRef.current === pendingApproval.id
              ? activeApprovalSinceRef.current
              : Date.now(),
          )
        : undefined;
      const command = parseHaloVoiceCommand(rawText, {
        hasPendingApproval: pendingApproval !== null,
        isBusy: turnRunningRef.current || snap.status === "acting",
        pendingApprovalGuardCode: pendingApproval?.guardCode,
        pendingApprovalCreatedAt: effectiveApprovalCreatedAt,
        speechStartedAt,
      });
      if (command === null) {
        if (!primarySpeakingRef.current) {
          if (pendingApproval !== null) {
            const reminder = isHighConsequenceGuardCode(pendingApproval.guardCode)
              ? `${pendingApproval.summary} — say "Approve" or "Cancel" explicitly`
              : `${pendingApproval.summary} — say "Approve" or "Cancel"`;
            updateVoiceState({
              phase: "awaiting_approval",
              level: 0,
              detail: reminder,
            });
          } else if (turnRunningRef.current) {
            updateVoiceState({
              phase: snap.status === "acting" ? "acting" : "thinking",
              detail:
                snap.status === "acting" && snap.lease?.app
                  ? `Controlling ${snap.lease.app}`
                  : "Working on your request…",
            });
          } else {
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
            });
          }
        }
        return;
      }

      switch (command.kind) {
        case "disarm": {
          updateVoiceState({ transcript: rawText, detail: "Disarming HALO…" });
          await disarmAndStopAll(envId, "voice_disarm");
          return;
        }
        case "mute": {
          setHaloVoiceMuted(true);
          return;
        }
        case "approve": {
          const pending = snap.pendingApprovals[0];
          const approveSince = pending
            ? Math.max(
                pending.createdAt,
                activeApprovalIdRef.current === pending.id
                  ? activeApprovalSinceRef.current
                  : Date.now(),
              )
            : undefined;
          if (
            !pending ||
            approveSince === undefined ||
            !isUtteranceEligibleForApproval(speechStartedAt, approveSince)
          ) {
            updateVoiceState({
              phase: "awaiting_approval",
              level: 0,
              detail: pending
                ? `${pending.summary} — say "Approve" or "Cancel" after the prompt`
                : "Listening — just speak",
            });
            return;
          }
          updateVoiceState({
            phase: turnRunningRef.current ? "acting" : mutedRef.current ? "muted" : "listening",
            transcript: rawText,
            detail: "Approved",
          });
          await runAtomCommand(
            registry,
            haloResolveApprovalCommand,
            {
              environmentId: envId,
              input: {
                id: pending.id,
                decision: "allow",
                grantForConversation: command.grantForConversation,
              },
            },
            { reportFailure: false, reportDefect: false },
          );
          return;
        }
        case "deny": {
          const pending = snap.pendingApprovals[0];
          if (!pending) return;
          updateVoiceState({ transcript: rawText, detail: "Canceled" });
          await runAtomCommand(
            registry,
            haloResolveApprovalCommand,
            {
              environmentId: envId,
              input: { id: pending.id, decision: "deny" },
            },
            { reportFailure: false, reportDefect: false },
          );
          speakFeedback("Canceled.");
          return;
        }
        case "interrupt": {
          cancelHaloSpeechOutput();
          const activeRef = sessionThreadRefCurrent.current;
          if (activeRef) {
            void stopThreadSession({
              environmentId: activeRef.environmentId,
              input: { threadId: activeRef.threadId },
            });
          }
          await runAtomCommand(
            registry,
            haloKillCommand,
            { environmentId: envId, input: { disarm: false, reason: "voice_interrupt" } },
            { reportFailure: false, reportDefect: false },
          );
          turnRunningRef.current = false;
          activeToolLabelRef.current = null;
          speakFeedback("Stopped.");
          return;
        }
        case "status_check": {
          const statusReply =
            snap.status === "acting" && snap.lease?.app
              ? `Still working in ${snap.lease.app}.`
              : activeToolLabelRef.current
                ? `Still working — ${activeToolLabelRef.current.toLowerCase()}.`
                : "Still working on your request.";
          speakFeedback(statusReply, { interrupt: true });
          return;
        }
        case "local_procedure": {
          const cue = formatHaloMicroFeedback(command) ?? "Running local fast-path…";
          updateVoiceState({
            phase: "acting",
            transcript: rawText,
            detail: cue,
            error: null,
          });
          speakMicroFeedback(cue);
          const procResult = await runAtomCommand(
            registry,
            haloRunLocalProcedureCommand,
            { environmentId: envId, input: command.procedure },
            { reportFailure: false, reportDefect: false },
          );
          if (procResult._tag === "Success") {
            const receiptText = `${procResult.value.summary} · ${procResult.value.ms} ms · Local`;
            showReceipt(receiptText);
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              detail: procResult.value.summary,
              error: null,
            });
            return;
          }
          // If an app name wasn't found locally (e.g. a document/tab name), gracefully fall back to the agent;
          // if refused by Incognito Shield or hands-off policy, report clearly instead of bypassing.
          const errStr = String(procResult.cause ?? "");
          if (/guard_refused|Incognito Shield|hands-off|locked/i.test(errStr)) {
            const msg = /Incognito Shield/i.test(errStr)
              ? "Blocked by Incognito Shield."
              : "Blocked by HALO safety policy.";
            showReceipt(msg);
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              detail: msg,
            });
            speakFeedback(msg);
            return;
          }
          await dispatchVoicePrompt(envId, rawText, cue);
          return;
        }
        case "reflex": {
          const cue = formatHaloMicroFeedback(command) ?? "Acting…";
          updateVoiceState({
            phase: "acting",
            transcript: rawText,
            detail: cue,
            error: null,
          });
          speakMicroFeedback(cue);
          const executor = executeReflexRef.current;
          if (executor) {
            try {
              const reflexResult = await executor(envId, command.reflex);
              if (reflexResult?.ok) {
                const summary = reflexResult.summary ?? cue.replace(/…$/u, "");
                const msPart = reflexResult.ms !== undefined ? ` · ${reflexResult.ms} ms` : "";
                showReceipt(`${summary}${msPart} · Reflex`);
                updateVoiceState({
                  phase: mutedRef.current ? "muted" : "listening",
                  detail: summary,
                  error: null,
                });
                return;
              }
              if (reflexResult?.blockedReason) {
                showReceipt(reflexResult.blockedReason);
                updateVoiceState({
                  phase: mutedRef.current ? "muted" : "listening",
                  detail: reflexResult.blockedReason,
                });
                speakFeedback(reflexResult.blockedReason);
                return;
              }
            } catch {
              // Fall back cleanly to the agent turn on transient reflex transport errors.
            }
          }
          await dispatchVoicePrompt(envId, rawText, cue);
          return;
        }
        case "save_workflow": {
          const promptToSave = lastUserPromptRef.current?.trim();
          if (!promptToSave) {
            const msg = "Give me a task first, then say save this workflow.";
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              transcript: rawText,
              detail: msg,
            });
            speakFeedback(msg);
            return;
          }
          const saveRes = await runAtomCommand(
            registry,
            haloSaveWorkflowCommand,
            {
              environmentId: envId,
              input: { name: command.name, prompt: promptToSave },
            },
            { reportFailure: false, reportDefect: false },
          );
          if (saveRes._tag === "Success") {
            showReceipt(`Saved workflow · ${command.name}`);
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              transcript: rawText,
              detail: `Saved workflow "${command.name}"`,
            });
            speakFeedback(`Saved workflow ${command.name}.`);
          } else {
            speakFeedback("Could not save that workflow.");
          }
          return;
        }
        case "run_workflow": {
          const needle = command.name.trim().toLowerCase();
          const workflows = haloStateRef.current.workflows;
          const matched =
            workflows.find((wf) => wf.name.toLowerCase() === needle) ??
            workflows.find((wf) => wf.name.toLowerCase().includes(needle));
          if (!matched) {
            const msg = `No saved workflow named ${command.name}.`;
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              transcript: rawText,
              detail: msg,
            });
            speakFeedback(msg);
            return;
          }
          showReceipt(`Workflow · ${matched.name}`);
          void runAtomCommand(
            registry,
            haloSaveWorkflowCommand,
            {
              environmentId: envId,
              input: {
                id: matched.id,
                name: matched.name,
                prompt: matched.prompt,
                markRun: true,
              },
            },
            { reportFailure: false, reportDefect: false },
          );
          await dispatchVoicePrompt(envId, matched.prompt);
          return;
        }
        case "prompt": {
          await dispatchVoicePrompt(envId, command.text);
          return;
        }
      }
    },
    [
      disarmAndStopAll,
      dispatchVoicePrompt,
      registry,
      showReceipt,
      speakFeedback,
      speakMicroFeedback,
      stopThreadSession,
    ],
  );

  const handleTranscriptRef = useRef(handleTranscript);
  useEffect(() => {
    handleTranscriptRef.current = handleTranscript;
  }, [handleTranscript]);

  // Reset the HALO voice thread reference only when disarming or switching environments,
  // never when server config refreshes or a transient WebSocket reconnect occurs.
  useEffect(() => {
    if (!haloArmed || environmentId === null) {
      cancelHaloSpeechOutput();
      closeHaloAudioPlayback();
      speakingRef.current = false;
      primarySpeakingRef.current = false;
      microFeedbackSpeakingRef.current = false;
      lastMicroFeedbackAtRef.current = null;
      turnRunningRef.current = false;
      threadCreatedRef.current = false;
      sessionThreadRefCurrent.current = null;
      sessionModelKeyRef.current = null;
      activeApprovalIdRef.current = null;
      activeApprovalSinceRef.current = 0;
      activeToolLabelRef.current = null;
      speechQueueRef.current.length = 0;
      spokenMessageIdsRef.current.clear();
      spokenCharCountByMessageIdRef.current.clear();
      spokenApprovalIdsRef.current.clear();
      liveContextCacheRef.current?.clear();
      if (voiceState.active || voiceState.sessionThreadRef !== null) {
        updateVoiceState({ ...INITIAL_VOICE_STATE });
      }
    }
  }, [environmentId, haloArmed]);

  // Main hands-free VAD + continuous Whisper loop while HALO is armed.
  useEffect(() => {
    if (!haloArmed || !prepared || environmentId === null) {
      return;
    }

    const abortController = new AbortController();
    const signal = abortController.signal;
    let stream: MediaStream | undefined;
    let audioContext: AudioContext | undefined;
    let worklet: AudioWorkletNode | undefined;
    let vadController: ReturnType<typeof createHaloVadController> | undefined;
    let recoveryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let sttRetryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let deviceChangeTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
    let detachDeviceChange: (() => void) | undefined;
    let captureEpoch = 0;
    let activeSpeechStream: {
      readonly handle: ReturnType<typeof openSpeechStream>;
      readonly abort: AbortController;
      failed: boolean;
    } | null = null;
    const trackCleanups: Array<() => void> = [];

    const cancelActiveSpeechStream = () => {
      const current = activeSpeechStream;
      activeSpeechStream = null;
      if (!current) return;
      try {
        current.handle.cancel();
      } catch {
        // Ignore cancel errors during cleanup.
      }
      current.abort.abort();
    };

    const cleanupAudio = () => {
      if (recoveryTimer !== undefined) {
        globalThis.clearTimeout(recoveryTimer);
        recoveryTimer = undefined;
      }
      cancelActiveSpeechStream();
      for (const off of trackCleanups.splice(0)) {
        try {
          off();
        } catch {
          // Ignore listener removal errors.
        }
      }
      vadController?.dispose();
      vadController = undefined;
      try {
        if (worklet) {
          worklet.onprocessorerror = null;
          worklet.port.onmessage = null;
        }
        worklet?.disconnect();
        worklet?.port.close();
      } catch {
        // Ignore teardown errors.
      }
      worklet = undefined;
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
      if (audioContext) {
        void audioContext.close().catch(() => undefined);
      }
      audioContext = undefined;
    };

    const startHandsFreeLoop = async () => {
      updateVoiceState({
        active: true,
        phase: "starting",
        muted: false,
        level: 0,
        transcript: null,
        detail: "Preparing hands-free voice…",
        error: null,
      });

      // Pre-warm bundled Kokoro-82M neural TTS in the background while mic/STT initializes.
      if (
        haloStateRef.current.settings.voiceEngine === "kokoro" &&
        typeof window !== "undefined" &&
        window.desktopBridge?.halo?.warmupVoice
      ) {
        void window.desktopBridge.halo.warmupVoice().catch(() => undefined);
      }

      // 1. Ensure Workshop's on-device speech recognition model is ready (auto-download if needed).
      let streamingCapable = false;
      let cachedStreamUrl: string | null = null;
      try {
        const status = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared), { signal });
        if (signal.aborted) return;
        if (!status.supported) {
          updateVoiceState({
            phase: "error",
            detail: status.reason || "Local speech engine unavailable on this Mac.",
            error: status.reason || "Local speech engine unavailable.",
          });
          return;
        }
        streamingCapable = Boolean(status.supportsStreaming || status.supportsBufferedStreaming);
        if (status.state !== "ready") {
          updateVoiceState({
            phase: "starting",
            detail: "Downloading local listening model (first time only)…",
          });
          const catalog = await runEnvironmentSpeech(getEnvironmentSpeechModels(prepared), {
            signal,
          });
          if (signal.aborted) return;
          const choice = chooseSetupSpeechModel(catalog.models, {
            selectedModelId: status.modelId,
            intent: speechSettingsRef.current.speechLanguage,
            preferred: preferredSpeechLanguages(),
          });
          const targetModelId = choice?.model.id ?? status.modelId;
          const targetModelName = choice?.model.name ?? "local voice model";

          // Poll download progress cleanly so new users see exact % progress on first arm.
          const progressTimer = window.setInterval(() => {
            if (signal.aborted) return;
            void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared), { signal })
              .then((latest) => {
                if (signal.aborted) return;
                const entry = latest.models.find((m) => m.id === targetModelId);
                if (!entry) return;
                if (entry.state === "verifying") {
                  updateVoiceState({
                    phase: "starting",
                    detail: `Verifying ${targetModelName}…`,
                  });
                } else if (
                  entry.state === "downloading" &&
                  entry.size > 0 &&
                  entry.downloaded !== undefined
                ) {
                  const pct = Math.min(
                    99,
                    Math.max(0, Math.round((entry.downloaded / entry.size) * 100)),
                  );
                  updateVoiceState({
                    phase: "starting",
                    detail: `Downloading ${targetModelName} (${pct}%)…`,
                  });
                }
              })
              .catch(() => undefined);
          }, 600);

          let downloaded;
          try {
            downloaded = await runEnvironmentSpeech(
              downloadEnvironmentSpeechModel(prepared, targetModelId),
              { signal },
            );
          } finally {
            window.clearInterval(progressTimer);
          }
          if (signal.aborted) return;
          const installed = downloaded.models.some(
            (m) => m.id === targetModelId && m.state === "installed",
          );
          if (installed && targetModelId !== status.modelId) {
            await runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, targetModelId), {
              signal,
            }).catch(() => undefined);
          }
          if (signal.aborted) return;
        }
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof Error && err.message.trim()
            ? err.message
            : "Could not initialize local voice engine.";
        updateVoiceState({ phase: "error", detail: message, error: message });
        return;
      }

      // Resolve streaming WebSocket URL up front when supported so speech onset opens with 0ms delay.
      if (streamingCapable) {
        try {
          cachedStreamUrl = await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared), {
            signal,
          });
        } catch {
          streamingCapable = false;
          cachedStreamUrl = null;
        }
        if (signal.aborted) return;
      }

      // 2. Open microphone with echo cancellation + 16 kHz PCM capture worklet + bounded recovery.
      let transcribing = false;
      const utteranceQueue: CapturedVoiceUtterance[] = [];
      const MAX_QUEUED_UTTERANCES = 3;

      const getTranscriptionOptions = (): SpeechTranscriptionOptions => {
        const current = speechSettingsRef.current;
        return {
          speechLanguage: current.speechLanguage,
          speechTranslateToEnglish: current.speechTranslateToEnglish,
          speechCustomWords: resolveSpeechVocabulary({
            personal: current.speechCustomWords,
            project: [],
          }),
          speechRemoveFillerWords: current.speechRemoveFillerWords,
          speechSilenceFiltering: current.speechSilenceFiltering,
        };
      };

      const startStreamingForUtterance = (preRollChunks: readonly Float32Array[]) => {
        cancelActiveSpeechStream();
        if (!streamingCapable || !cachedStreamUrl || signal.aborted) return;
        const utteranceAbort = new AbortController();
        const onOuterAbort = () => utteranceAbort.abort();
        signal.addEventListener("abort", onOuterAbort, { once: true });
        utteranceAbort.signal.addEventListener(
          "abort",
          () => signal.removeEventListener("abort", onOuterAbort),
          { once: true },
        );
        try {
          const entry = {
            abort: utteranceAbort,
            failed: false,
            handle: openSpeechStream({
              url: cachedStreamUrl,
              options: getTranscriptionOptions(),
              signal: utteranceAbort.signal,
              canSend: () => !signal.aborted && haloStateRef.current.armed,
              onText: (partial: SpeechStreamText) => {
                if (signal.aborted || utteranceAbort.signal.aborted) return;
                const liveText = [partial.committed, partial.tentative]
                  .map((part) => part.trim())
                  .filter(Boolean)
                  .join(" ")
                  .trim();
                if (liveText) {
                  updateVoiceState({
                    transcript: liveText,
                    detail: liveText,
                    error: null,
                  });
                }
              },
              onError: () => {
                entry.failed = true;
              },
            }),
          };
          activeSpeechStream = entry;
          for (const chunk of preRollChunks) {
            entry.handle.feed(chunk);
          }
        } catch {
          utteranceAbort.abort();
          activeSpeechStream = null;
        }
      };

      const drainQueue = () => {
        if (signal.aborted || transcribing || utteranceQueue.length === 0) return;
        const next = utteranceQueue.shift();
        if (next) {
          startTranscription(next, 0);
        }
      };

      const startTranscription = (utterance: CapturedVoiceUtterance, attempt: number) => {
        const pcmBytes = concatFloat32ChunksToBytes(utterance.chunks);
        if (pcmBytes.byteLength < 16_000 * 4 * 0.2) {
          if (!speakingRef.current && !turnRunningRef.current && haloStateRef.current.armed) {
            updateVoiceState({
              phase: mutedRef.current ? "muted" : "listening",
              level: 0,
              detail: mutedRef.current ? "Microphone muted" : "Listening — just speak",
            });
          }
          drainQueue();
          return;
        }
        transcribing = true;
        updateVoiceState({
          phase: "transcribing",
          level: 0,
          detail: attempt > 0 ? "Retrying transcription…" : "Understanding…",
          error: null,
        });
        void runEnvironmentSpeech(
          transcribeEnvironmentPcm(prepared, pcmBytes, getTranscriptionOptions(), () => true),
          { signal },
        )
          .then((result) => {
            if (signal.aborted) return;
            updateVoiceState({ error: null });
            return handleTranscriptRef.current(
              environmentId,
              result.text,
              utterance.speechStartedAt,
            );
          })
          .catch((err: unknown) => {
            if (signal.aborted) return;
            const errMessage =
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : "Local speech recognition failed.";
            if (attempt < MAX_STT_RETRIES && haloStateRef.current.armed) {
              updateVoiceState({
                phase: "error",
                level: 0,
                detail: "Speech recognition interrupted — retrying…",
                error: errMessage,
              });
              const delayMs = STT_RETRY_BASE_MS * (attempt + 1);
              sttRetryTimer = globalThis.setTimeout(() => {
                sttRetryTimer = undefined;
                if (signal.aborted || !haloStateRef.current.armed) return;
                startTranscription(utterance, attempt + 1);
              }, delayMs);
              return;
            }
            const shortError = formatTextForSpeech(errMessage, 120) || errMessage;
            updateVoiceState({
              phase: "error",
              level: 0,
              detail: `Speech recognition error: ${shortError}`,
              error: errMessage,
            });
          })
          .finally(() => {
            if (sttRetryTimer === undefined) {
              transcribing = false;
              drainQueue();
            }
          });
      };

      const flushUtterance = (utterance: CapturedVoiceUtterance) => {
        const currentStream = activeSpeechStream;
        activeSpeechStream = null;
        if (signal.aborted || utterance.chunks.length === 0) {
          if (currentStream) {
            try {
              currentStream.handle.cancel();
            } catch {
              // Ignore cancel errors.
            }
            currentStream.abort.abort();
          }
          return;
        }
        if (currentStream && !currentStream.failed && !transcribing) {
          transcribing = true;
          let handedOffToBatch = false;
          updateVoiceState({
            phase: "transcribing",
            level: 0,
            detail: "Finalizing…",
            error: null,
          });
          void currentStream.handle
            .finish()
            .then((text) => {
              if (signal.aborted) return;
              const trimmed = text.trim();
              if (!trimmed) {
                // Fall back to batch transcription if streaming yielded empty text.
                handedOffToBatch = true;
                transcribing = false;
                startTranscription(utterance, 0);
                return;
              }
              updateVoiceState({ error: null });
              return handleTranscriptRef.current(environmentId, trimmed, utterance.speechStartedAt);
            })
            .catch(() => {
              if (signal.aborted) return;
              // Seamless fallback to batch transcription with bounded retry.
              handedOffToBatch = true;
              transcribing = false;
              startTranscription(utterance, 0);
            })
            .finally(() => {
              currentStream.abort.abort();
              if (!handedOffToBatch && sttRetryTimer === undefined) {
                transcribing = false;
                drainQueue();
              }
            });
          return;
        }
        if (currentStream) {
          try {
            currentStream.handle.cancel();
          } catch {
            // Ignore cancel errors.
          }
          currentStream.abort.abort();
        }
        if (transcribing) {
          if (utteranceQueue.length >= MAX_QUEUED_UTTERANCES) {
            utteranceQueue.shift();
          }
          utteranceQueue.push(utterance);
          return;
        }
        startTranscription(utterance, 0);
      };

      const openMicrophoneCapture = async (recoveryAttempt: number): Promise<void> => {
        if (signal.aborted) return;
        // Tear down any active capture/recovery timer before starting a new epoch so
        // concurrent track.ended + devicechange events can NEVER leak two open streams.
        cleanupAudio();
        const myEpoch = ++captureEpoch;
        let faultHandled = false;

        const handleMicFault = (reason: string) => {
          if (faultHandled || signal.aborted || myEpoch !== captureEpoch) return;
          faultHandled = true;
          cleanupAudio();
          if (recoveryAttempt < MAX_MIC_RECOVERY_ATTEMPTS && haloStateRef.current.armed) {
            updateVoiceState({
              phase: "starting",
              level: 0,
              detail: "Microphone interrupted — reconnecting…",
              error: reason,
            });
            const delayMs = MIC_RECOVERY_BASE_MS * (recoveryAttempt + 1);
            recoveryTimer = globalThis.setTimeout(() => {
              recoveryTimer = undefined;
              if (signal.aborted || myEpoch !== captureEpoch) return;
              void openMicrophoneCapture(recoveryAttempt + 1);
            }, delayMs);
            return;
          }
          updateVoiceState({
            phase: "error",
            level: 0,
            detail: "Microphone disconnected. Check your audio input device.",
            error: reason,
          });
        };

        try {
          const microphoneId = clientSettings.voiceMicrophone;
          const audioConstraints: MediaTrackConstraints = {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            ...(microphoneId ? { deviceId: { ideal: microphoneId } } : {}),
          };
          const media = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
          if (signal.aborted || myEpoch !== captureEpoch) {
            media.getTracks().forEach((track) => track.stop());
            return;
          }
          stream = media;
          const activeTrackLabel = media.getAudioTracks()[0]?.label?.trim() || null;
          updateVoiceState({ micLabel: activeTrackLabel });

          for (const track of media.getAudioTracks()) {
            const onTrackEnded = () => {
              handleMicFault("Microphone audio track ended unexpectedly.");
            };
            track.addEventListener("ended", onTrackEnded, { once: true });
            trackCleanups.push(() => track.removeEventListener("ended", onTrackEnded));
          }

          const context = new AudioContext();
          audioContext = context;
          await context.audioWorklet.addModule(workletUrl);
          if (signal.aborted || myEpoch !== captureEpoch) {
            media.getTracks().forEach((track) => track.stop());
            void context.close().catch(() => undefined);
            if (stream === media) stream = undefined;
            if (audioContext === context) audioContext = undefined;
            return;
          }
          const node = new AudioWorkletNode(context, "t3-pcm-capture", {
            channelCount: 1,
            processorOptions: { continuous: true },
          });
          worklet = node;

          node.onprocessorerror = () => {
            handleMicFault("Audio capture processor encountered a runtime error.");
          };

          const controller = createHaloVadController({
            isMuted: () => mutedRef.current,
            isSpeaking: () => speakingRef.current,
            isBargeInEnabled: () => haloStateRef.current.settings.bargeInEnabled,
            getSpeakCooldownUntil: () => speakCooldownUntilRef.current,
            onBargeIn: () => {
              cancelHaloSpeechOutput();
              speakingRef.current = false;
              speakCooldownUntilRef.current = 0;
              try {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
                node.port.postMessage("discard");
              } catch {
                // Ignore if port already closed.
              }
            },
            onFlushWorklet: () => {
              try {
                // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
                node.port.postMessage("flush");
              } catch {
                // Safety timeout inside VAD controller handles flush completion if port closed.
              }
            },
            onPhaseUpdate: (patch) => updateVoiceState(patch),
            onSpeechStart: (_startedAt, preRollChunks) => {
              if (
                microFeedbackSpeakingRef.current ||
                ((speakingRef.current || primarySpeakingRef.current) &&
                  haloStateRef.current.pendingApprovals.length === 0)
              ) {
                cancelHaloSpeechOutput();
                speakingRef.current = false;
                primarySpeakingRef.current = false;
                microFeedbackSpeakingRef.current = false;
              }
              startStreamingForUtterance(preRollChunks);
              liveContextCacheRef.current?.prefetch(environmentId);
            },
            onSpeechChunk: (chunk) => {
              if (activeSpeechStream && !activeSpeechStream.failed) {
                activeSpeechStream.handle.feed(chunk);
              }
            },
            onSpeechDiscarded: () => {
              cancelActiveSpeechStream();
              liveContextCacheRef.current?.clear();
            },
            onUtterance: (utterance) => flushUtterance(utterance),
          });
          vadController = controller;

          // oxlint-disable-next-line unicorn/prefer-add-event-listener -- assigning onmessage also starts the MessagePort
          node.port.onmessage = ({ data }: MessageEvent<HaloWorkletMessage>) => {
            if (signal.aborted || myEpoch !== captureEpoch) return;
            controller.handleMessage(data);
          };

          context.createMediaStreamSource(media).connect(node);
          node.connect(context.destination);
          await context.resume();
          if (signal.aborted || myEpoch !== captureEpoch) {
            media.getTracks().forEach((track) => track.stop());
            void context.close().catch(() => undefined);
            if (stream === media) stream = undefined;
            if (audioContext === context) audioContext = undefined;
            return;
          }
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
          node.port.postMessage("start");

          updateVoiceState({
            active: true,
            phase: mutedRef.current ? "muted" : "listening",
            level: 0,
            detail: "Listening — just speak",
            error: null,
          });
        } catch (err) {
          if (myEpoch === captureEpoch) {
            cleanupAudio();
          }
          if (signal.aborted || myEpoch !== captureEpoch) return;
          const message =
            err instanceof Error && err.message.trim()
              ? err.message
              : "Microphone access denied. Allow Microphone for Alstead Workshop in System Settings.";
          if (recoveryAttempt > 0 && recoveryAttempt < MAX_MIC_RECOVERY_ATTEMPTS) {
            handleMicFault(message);
            return;
          }
          updateVoiceState({ phase: "error", detail: message, error: message });
        }
      };

      await openMicrophoneCapture(0);

      // Reconnect smoothly when Bluetooth headphones / USB microphones are attached or removed.
      if (
        !signal.aborted &&
        typeof navigator !== "undefined" &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.addEventListener === "function"
      ) {
        const onDeviceChange = () => {
          if (signal.aborted || !haloStateRef.current.armed) return;
          if (recoveryTimer !== undefined) {
            globalThis.clearTimeout(recoveryTimer);
            recoveryTimer = undefined;
          }
          if (deviceChangeTimer !== undefined) {
            globalThis.clearTimeout(deviceChangeTimer);
          }
          deviceChangeTimer = globalThis.setTimeout(() => {
            deviceChangeTimer = undefined;
            if (signal.aborted || !haloStateRef.current.armed) return;
            cleanupAudio();
            updateVoiceState({
              phase: "starting",
              level: 0,
              detail: "Audio device changed — reconnecting microphone…",
              error: null,
            });
            void openMicrophoneCapture(0);
          }, DEVICE_CHANGE_DEBOUNCE_MS);
        };
        navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
        detachDeviceChange = () => {
          navigator.mediaDevices.removeEventListener("devicechange", onDeviceChange);
        };
      }
    };

    void startHandsFreeLoop();

    return () => {
      abortController.abort();
      if (detachDeviceChange) {
        try {
          detachDeviceChange();
        } catch {
          // Ignore removal errors.
        }
        detachDeviceChange = undefined;
      }
      if (deviceChangeTimer !== undefined) {
        globalThis.clearTimeout(deviceChangeTimer);
        deviceChangeTimer = undefined;
      }
      if (recoveryTimer !== undefined) {
        globalThis.clearTimeout(recoveryTimer);
        recoveryTimer = undefined;
      }
      if (sttRetryTimer !== undefined) {
        globalThis.clearTimeout(sttRetryTimer);
        sttRetryTimer = undefined;
      }
      cleanupAudio();
      liveContextCacheRef.current?.clear();
      cancelHaloSpeechOutput();
      closeHaloAudioPlayback();
      speakingRef.current = false;
      primarySpeakingRef.current = false;
      microFeedbackSpeakingRef.current = false;
    };
  }, [clientSettings.voiceMicrophone, environmentId, haloArmed, prepared]);
}
