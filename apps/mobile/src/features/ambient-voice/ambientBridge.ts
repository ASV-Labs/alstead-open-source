import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export interface QuickDictationResult {
  readonly transcript: string;
  readonly cancelled: boolean;
}

interface T3VoiceAmbientNativeModule {
  startQuickDictation(prompt?: string | null): Promise<QuickDictationResult>;
  syncAmbientState(stateJson: string, scheme: string): void;
  sendWatchAck(ackJson: string): void;
  sendWatchReply(replyJson: string): void;
  drainPendingWatchPrompts(): string[];
  addListener?: (
    eventName: "onWatchVoicePrompt" | "onWatchSyncRequested",
    listener: (event?: { readonly payloadJson?: string }) => void,
  ) => { remove: () => void };
}

function getModule(): T3VoiceAmbientNativeModule | null {
  if (Platform.OS !== "android") return null;
  try {
    return requireOptionalNativeModule<T3VoiceAmbientNativeModule>("T3VoiceAmbient");
  } catch {
    return null;
  }
}

export function isAmbientVoiceAvailable(): boolean {
  return getModule() !== null;
}

export async function startAndroidQuickDictation(prompt?: string): Promise<QuickDictationResult> {
  const mod = getModule();
  if (!mod) {
    return { transcript: "", cancelled: true };
  }
  return mod.startQuickDictation(prompt ?? null);
}

export function syncAmbientWidgetAndWatchState(stateJson: string, scheme: string): void {
  getModule()?.syncAmbientState(stateJson, scheme);
}

export type WatchPromptAckCode = "TARGET_OFFLINE" | "NO_PROJECT" | "DISPATCH_FAILED";

export interface WatchPromptAckPayload {
  readonly clientMessageId: string;
  readonly status: "sent" | "queued" | "error";
  readonly code?: WatchPromptAckCode;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly detail?: string;
}

export function sendWatchPromptAck(payload: WatchPromptAckPayload): void {
  getModule()?.sendWatchAck(JSON.stringify(payload));
}

export function sendWatchAgentReply(payload: {
  readonly clientMessageId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly statusWord: string;
  readonly replyText: string;
}): void {
  getModule()?.sendWatchReply(JSON.stringify(payload));
}

export function drainPendingWatchPrompts(): ReadonlyArray<string> {
  return getModule()?.drainPendingWatchPrompts() ?? [];
}

export function subscribeToWatchPrompts(
  listener: (payloadJson: string) => void,
): (() => void) | null {
  const mod = getModule();
  if (!mod?.addListener) return null;
  const sub = mod.addListener("onWatchVoicePrompt", (event) => {
    if (event?.payloadJson) listener(event.payloadJson);
  });
  return () => sub.remove();
}

export function subscribeToWatchSyncRequests(listener: () => void): (() => void) | null {
  const mod = getModule();
  if (!mod?.addListener) return null;
  const sub = mod.addListener("onWatchSyncRequested", () => {
    listener();
  });
  return () => sub.remove();
}
