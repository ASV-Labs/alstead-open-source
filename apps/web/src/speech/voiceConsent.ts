import { VoiceTranscriptionDestination } from "@alstead/contracts";
import * as Schema from "effect/Schema";
import { randomUUID } from "../lib/utils";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

// Separate keys: a stale window saving ordinary preferences must not restore either grant.
const AUDIO_KEY = "alstead:voice-audio-grant:v1";
const CLEANUP_KEY = "alstead:voice-cleanup-grant:v1";
const PROMPT_MODE_KEY = "alstead:voice-prompt-mode-override:v1";
const Grant = Schema.Struct({ id: Schema.String, destination: VoiceTranscriptionDestination });
// Null means this device never chose; "off" is an explicit choice not to send audio.
const AudioChoice = Schema.NullOr(Schema.Union([Grant, Schema.Literal("off")]));
const CleanupGrant = Schema.NullOr(Schema.String);
const decodeAudioChoice = Schema.decodeSync(Schema.fromJsonString(AudioChoice));

export function useAudioChoice() {
  return useLocalStorage(AUDIO_KEY, null, AudioChoice)[0];
}

export function chooseAudioDestination(destination: VoiceTranscriptionDestination | null) {
  writeLocalStorageValue(
    AUDIO_KEY,
    destination ? { id: randomUUID(), destination } : ("off" as const),
    null,
    AudioChoice,
  );
}

// Bind this recording to this act of consent, even if the user later reselects the same destination.
export function bindAudioGrant(id: string) {
  try {
    const raw = window.localStorage.getItem(AUDIO_KEY);
    const choice = raw ? decodeAudioChoice(raw) : null;
    if (!choice || choice === "off" || choice.id !== id) return () => false;
    return () => {
      try {
        return window.localStorage.getItem(AUDIO_KEY) === raw;
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export function useCleanupGrant() {
  return useLocalStorage(CLEANUP_KEY, null, CleanupGrant)[0];
}
export function readCleanupGrant() {
  return readLocalStorageValue(CLEANUP_KEY, null, CleanupGrant);
}
export function chooseTranscriptCleanup(enabled: boolean) {
  writeLocalStorageValue(CLEANUP_KEY, enabled ? randomUUID() : null, null, CleanupGrant);
}

/**
 * Per-device Slop-to-Prompt override grant. Decoupled from everyday cleanup so turning
 * Slop-to-Prompt ON explicitly authorizes prompt shaping even while everyday cleanup is off.
 */
export function usePromptModeOverrideGrant() {
  return useLocalStorage(PROMPT_MODE_KEY, null, CleanupGrant)[0];
}
export function readPromptModeOverrideGrant() {
  return readLocalStorageValue(PROMPT_MODE_KEY, null, CleanupGrant);
}
export function setPromptModeOverride(enabled: boolean) {
  writeLocalStorageValue(PROMPT_MODE_KEY, enabled ? randomUUID() : null, null, CleanupGrant);
}
