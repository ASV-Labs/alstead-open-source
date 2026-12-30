// @vitest-environment jsdom
import type { HaloStateSnapshot } from "@alstead/contracts";
import * as Option from "effect/Option";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const voiceMocks = vi.hoisted(() => ({
  haloState: {
    supported: true,
    platform: "darwin",
    helperAvailable: true,
    helperPath: "/bin/halo",
    focusHelperReady: true,
    backgroundHelperReady: true,
    armed: true,
    status: "armed",
    lastError: null,
    permissions: {
      accessibility: true,
      screenRecording: true,
      inputMonitoring: true,
      fullDiskAccess: false,
      checkedAt: "2026-12-20T00:00:00.000Z",
    },
    settings: {
      observeAfterAction: true,
      coordinateRuler: false,
      setOfMark: true,
      compactScreenshots: true,
      interactiveAxOnly: true,
      browserFastPath: true,
      overlayEnabled: true,
      includeInLeanProfile: true,
      customHandsOffApps: [],
      voiceEngine: "off" as const,
      voiceId: "af_heart" as const,
      voiceSpeed: 1.05,
      incognitoShield: true,
      secretRedaction: true,
      promptInjectionGuard: true,
      bargeInEnabled: true,
      approvalMode: "hands_free" as const,
      modelSelection: null,
      spokenMicroFeedback: false,
      observationBoundActions: true,
      maxActionsPerSession: 80,
      maxConsecutiveErrors: 5,
      grounderMode: "hybrid" as const,
      grounderServerId: null,
      grounderModel: null,
      grounderProfile: "auto" as const,
      grounderMaxImageEdge: 1280,
      grounderRefineCrop: true,
    },
    lease: null,
    pendingApprovals: [],
    activeGrants: [],
    recentEvents: [],
    workflows: [],
    budget: {
      sessionActions: 0,
      maxActionsPerSession: 80,
      consecutiveErrors: 0,
      maxConsecutiveErrors: 5,
      breakerTripped: false,
    },
    actionCount: 0,
  } as HaloStateSnapshot,
  transcribeImpl: vi.fn(async () => ({ text: "" })),
  speechStatus: {
    supported: true,
    state: "ready",
    modelId: "whisper-base",
    reason: null,
    supportsStreaming: false,
    supportsBufferedStreaming: false,
  } as {
    supported: boolean;
    state: string;
    modelId: string;
    reason: string | null;
    supportsStreaming?: boolean;
    supportsBufferedStreaming?: boolean;
  },
  openSpeechStreamImpl: vi.fn(),
  runAtomCommandSpy: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  startTurnSpy: vi.fn(async (_arg: unknown) => ({ _tag: "Success" as const, value: {} })),
  environmentValue: null as unknown,
  threadProjectionValue: null as unknown,
  openScratchValue: { id: "proj-scratch" } as Record<string, unknown>,
}));

vi.mock("@effect/atom-react", () => ({
  RegistryContext: { _currentValue: null },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("@alstead/client-runtime/environment", () => ({
  scopeThreadRef: (environmentId: string, threadId: string) => ({ environmentId, threadId }),
}));
vi.mock("@alstead/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runAtomCommand: (...args: unknown[]) =>
      (voiceMocks.runAtomCommandSpy as (...a: unknown[]) => unknown)(...args),
  };
});
vi.mock("@alstead/client-runtime/voice-input", () => ({
  downloadEnvironmentSpeechModel: vi.fn(),
  getEnvironmentSpeechModels: vi.fn(),
  getEnvironmentSpeechStatus: vi.fn(() => "status-effect"),
  getEnvironmentSpeechStreamUrl: vi.fn(() => "stream-url-effect"),
  openSpeechStream: (...args: unknown[]) => voiceMocks.openSpeechStreamImpl(...args),
  selectEnvironmentSpeechModel: vi.fn(),
  transcribeEnvironmentPcm: vi.fn(() => "transcribe-effect"),
}));
vi.mock("../speech/runEnvironmentSpeech", () => ({
  runEnvironmentSpeech: vi.fn(async (effectTag: unknown) => {
    if (effectTag === "status-effect") {
      return voiceMocks.speechStatus;
    }
    if (effectTag === "stream-url-effect") {
      return "ws://127.0.0.1:4000/speech/stream";
    }
    if (effectTag === "transcribe-effect") {
      return voiceMocks.transcribeImpl();
    }
    return {};
  }),
}));
vi.mock("../speech/pcmWorklet.ts?worker&url", () => ({
  default: "mock-worklet-url",
}));
vi.mock("../state/projects", () => ({
  projectEnvironment: { openScratch: {} },
}));
vi.mock("../state/threads", () => ({
  threadEnvironment: { startTurn: {}, stopSession: {} },
}));
vi.mock("../state/entities", () => ({
  readProjects: () => [],
  useThreadProjection: () => voiceMocks.threadProjectionValue,
}));
vi.mock("../state/environments", () => ({
  useEnvironment: () => voiceMocks.environmentValue,
  usePrimaryEnvironmentId: () => "env-1",
}));
const stablePreparedOption = Option.some({ environmentId: "env-1" });
const stableClientSettings = {
  speechLanguage: "en",
  speechTranslateToEnglish: false,
  speechCustomWords: [] as string[],
  speechRemoveFillerWords: true,
  speechSilenceFiltering: false,
  voiceMicrophone: "",
};

vi.mock("../state/session", () => ({
  usePreparedConnection: () => stablePreparedOption,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () =>
    vi.fn(async () => ({ _tag: "Success", value: voiceMocks.openScratchValue })),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand:
    () =>
    (...args: unknown[]) =>
      voiceMocks.startTurnSpy(args[0]),
}));
vi.mock("./useHalo", () => ({
  haloKillCommand: { _mockTag: "halo.kill" },
  haloLiveContextCommand: { _mockTag: "halo.liveContext" },
  haloResolveApprovalCommand: { _mockTag: "halo.resolveApproval" },
  haloRunLocalProcedureCommand: { _mockTag: "halo.runLocalProcedure" },
  haloSaveWorkflowCommand: { _mockTag: "halo.saveWorkflow" },
  registerHaloVoiceEmergencyStop: () => () => undefined,
  useHaloState: () => voiceMocks.haloState,
}));
vi.mock("./useSettings", () => ({
  useClientSettings: () => stableClientSettings,
  usePrimarySettings: () => null,
}));

import {
  BARGE_IN_LEVEL_THRESHOLD,
  BARGE_IN_ONSET_FRAMES,
  BARGE_IN_TTS_GRACE_MS,
  HALO_SPEECH_CANCEL_SENTINEL,
  LIVE_CONTEXT_AWAIT_BUDGET_MS,
  LIVE_CONTEXT_TTL_MS,
  MAX_MIC_RECOVERY_ATTEMPTS,
  MAX_STT_RETRIES,
  MICRO_FEEDBACK_COOLDOWN_MS,
  MICRO_FEEDBACK_MAX_CHARS,
  MIC_RECOVERY_BASE_MS,
  MIN_VOICED_MS,
  SHORT_COMMAND_SILENCE_END_MS,
  STT_RETRY_BASE_MS,
  WORKLET_FLUSH_TIMEOUT_MS,
  cancelHaloSpeechOutput,
  closeHaloAudioPlayback,
  createHaloLiveContextCache,
  createHaloVadController,
  formatSpokenMicroFeedback,
  getHaloVoiceState,
  isHaloSpeechOutputActive,
  onHaloSpeechCancelled,
  previewHaloVoice,
  resolveHaloModelSelection,
  setHaloVoiceMuted,
  useHaloVoiceSession,
  withFastHaloModelOptions,
  type CapturedVoiceUtterance,
  type HaloVoiceSessionOptions,
  type HaloVoiceState,
} from "./useHaloVoice";
import { MIN_APPROVAL_REACTION_MS, parseHaloVoiceCommand } from "../components/halo/haloVoiceLogic";

function Harness({
  isLeader,
  options,
}: {
  readonly isLeader: boolean;
  readonly options?: HaloVoiceSessionOptions;
}) {
  useHaloVoiceSession(isLeader, options);
  return null;
}

describe("useHaloVoice (full-duplex barge-in, flush, cancellation, pre-prompt safety, STT & mic recovery)", () => {
  afterEach(() => {
    cancelHaloSpeechOutput();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("synchronously clears speaking state, notifies listeners, and sends direct Kokoro cancel signal on cancelHaloSpeechOutput()", () => {
    let speaking = true;
    const listener = vi.fn(() => {
      speaking = false;
    });
    const off = onHaloSpeechCancelled(listener);
    const pushOverlayEvent = vi.fn(async () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { pushOverlayEvent } },
    });
    try {
      const speakSpy = vi.fn();
      const cancelSpy = vi.fn();
      Object.defineProperty(window, "speechSynthesis", {
        configurable: true,
        value: {
          speak: speakSpy,
          cancel: cancelSpy,
          getVoices: () => [],
        },
      });
      class FakeUtterance {
        rate = 1;
        pitch = 1;
        voice: unknown = null;
        addEventListener() {}
      }
      vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);

      previewHaloVoice("Hello there", { voiceEngine: "system", voiceSpeed: 1.0 });
      expect(isHaloSpeechOutputActive()).toBe(true);
      expect(speakSpy).toHaveBeenCalledTimes(1);

      pushOverlayEvent.mockClear();
      speaking = true;
      cancelHaloSpeechOutput();
      expect(isHaloSpeechOutputActive()).toBe(false);
      expect(speaking).toBe(false);
      expect(listener).toHaveBeenCalled();
      expect(cancelSpy).toHaveBeenCalled();
      expect(pushOverlayEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "hud.state",
          detail: HALO_SPEECH_CANCEL_SENTINEL,
        }),
      );
    } finally {
      off();
    }
  });

  it("supports zero-echo full-duplex barge-in with adaptive echo floor and captures ONLY post-barge-in user speech", () => {
    let now = 10_000;
    let speaking = true;
    let cooldownUntil = 0;
    const utterances: CapturedVoiceUtterance[] = [];
    const phases: Array<Partial<HaloVoiceState>> = [];
    const onBargeIn = vi.fn(() => {
      speaking = false;
      cooldownUntil = 0;
    });
    const onFlushWorklet = vi.fn();

    const vad = createHaloVadController({
      isMuted: () => false,
      isSpeaking: () => speaking,
      getSpeakCooldownUntil: () => cooldownUntil,
      onBargeIn,
      onFlushWorklet,
      onPhaseUpdate: (patch) => phases.push(patch),
      onUtterance: (u) => utterances.push(u),
      now: () => now,
    });

    // Loud speaker echo during TTS adapts ttsEchoFloor upward so speaker self-echo does NOT barge in
    const echoChunk = new Float32Array(4_000).fill(0.05);
    vad.handleMessage(echoChunk);
    for (let i = 0; i < 12; i += 1) {
      now += 40;
      vad.handleMessage(0.21);
    }
    expect(onBargeIn).not.toHaveBeenCalled();
    expect(speaking).toBe(true);

    // Transient mouse click / keystroke burst (4 frames decaying over ~200ms) does NOT trigger barge-in
    for (const clickLevel of [0.55, 0.48, 0.43, 0.3]) {
      now += 50;
      vad.handleMessage(clickLevel);
    }
    now += 50;
    vad.handleMessage(0.05);
    expect(onBargeIn).not.toHaveBeenCalled();
    expect(speaking).toBe(true);

    // Sustained louder human speech above adaptive barge-in threshold cancels TTS immediately!
    const preBargeEchoChunk = new Float32Array(4_000).fill(0.35);
    vad.handleMessage(preBargeEchoChunk);
    for (let i = 0; i < BARGE_IN_ONSET_FRAMES; i += 1) {
      now += 50;
      vad.handleMessage(Math.max(0.6, BARGE_IN_LEVEL_THRESHOLD + 0.18));
    }
    expect(onBargeIn).toHaveBeenCalledTimes(1);
    expect(speaking).toBe(false);
    expect(phases.at(-1)?.phase).toBe("hearing");
    const bargeStartedAt = now;

    // User speaks "Stop" for >= MIN_VOICED_MS, then goes silent for SHORT_COMMAND_SILENCE_END_MS (550ms)
    now += 150;
    vad.handleMessage(0.3);
    now += 150;
    vad.handleMessage(0.28);
    const speechChunk = new Float32Array(2_400).fill(0.3);
    vad.handleMessage(speechChunk);
    now += SHORT_COMMAND_SILENCE_END_MS + 10;
    vad.handleMessage(0.01);
    expect(onFlushWorklet).toHaveBeenCalledTimes(1);

    // Worklet posts partial trailing tail (<8000 samples) then "flushed"
    const tailChunk = new Float32Array(1_600).fill(0.2);
    vad.handleMessage(tailChunk);
    vad.handleMessage("flushed");

    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.speechStartedAt).toBe(bargeStartedAt);
    // CRITICAL: Neither echoChunk nor preBargeEchoChunk (recorded during TTS) may contaminate STT!
    expect(utterances[0]!.chunks).toEqual([speechChunk, tailChunk]);
    vad.dispose();
  });

  it("rejects brief 100ms clicks/coughs via voiced duration (MIN_VOICED_MS) before flushing or invoking Whisper", () => {
    let now = 5_000;
    const utterances: CapturedVoiceUtterance[] = [];
    const onFlushWorklet = vi.fn();
    const onSpeechDiscarded = vi.fn();

    const vad = createHaloVadController({
      isMuted: () => false,
      isSpeaking: () => false,
      getSpeakCooldownUntil: () => 0,
      onBargeIn: vi.fn(),
      onFlushWorklet,
      onPhaseUpdate: vi.fn(),
      onUtterance: (u) => utterances.push(u),
      onSpeechDiscarded,
      now: () => now,
    });

    // Brief 80ms mouse click / cough: 2 onset frames + 1 frame at +80ms (< MIN_VOICED_MS = 200ms)
    now = 5_040;
    vad.handleMessage(0.25);
    now = 5_080;
    vad.handleMessage(0.25);
    vad.handleMessage(new Float32Array(1_200).fill(0.2));
    now = 5_160; // voicedMs = 80ms (< 200ms)
    vad.handleMessage(0.22);

    // Silence exceeds SHORT_COMMAND_SILENCE_END_MS -> MUST discard without flushing or calling onUtterance!
    now = 5_160 + SHORT_COMMAND_SILENCE_END_MS + 50;
    vad.handleMessage(0.01);

    expect(MIN_VOICED_MS).toBeGreaterThanOrEqual(200);
    expect(onFlushWorklet).not.toHaveBeenCalled();
    expect(utterances).toHaveLength(0);
    expect(onSpeechDiscarded).toHaveBeenCalledTimes(1);
    vad.dispose();
  });

  it("flushes trailing audio via safety timer and tracks speechStartedAt for pre-prompt safety", () => {
    vi.useFakeTimers();
    let now = 20_000;
    const utterances: CapturedVoiceUtterance[] = [];
    const onFlushWorklet = vi.fn();

    const vad = createHaloVadController({
      isMuted: () => false,
      isSpeaking: () => false,
      getSpeakCooldownUntil: () => 0,
      onBargeIn: vi.fn(),
      onFlushWorklet,
      onPhaseUpdate: vi.fn(),
      onUtterance: (u) => utterances.push(u),
      now: () => now,
    });

    // Speech onset begins at t = 20_100 and lasts 300ms (>= MIN_VOICED_MS)
    now = 20_050;
    vad.handleMessage(0.2);
    now = 20_100;
    vad.handleMessage(0.22);
    vad.handleMessage(new Float32Array(8_000).fill(0.25));
    now = 20_250;
    vad.handleMessage(0.24);
    now = 20_400;
    vad.handleMessage(0.21);

    // Approval pops up AFTER speech onset at t = 20_300
    const approvalCreatedAt = 20_300;

    now = 20_400 + SHORT_COMMAND_SILENCE_END_MS + 50;
    vad.handleMessage(0.01);
    expect(onFlushWorklet).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(WORKLET_FLUSH_TIMEOUT_MS + 10);
    expect(utterances).toHaveLength(1);
    expect(utterances[0]!.speechStartedAt).toBe(20_100);

    expect(
      parseHaloVoiceCommand("Approve", {
        hasPendingApproval: true,
        isBusy: true,
        pendingApprovalGuardCode: "effect-delete",
        pendingApprovalCreatedAt: approvalCreatedAt,
        speechStartedAt: utterances[0]!.speechStartedAt,
      }),
    ).toBeNull();

    expect(
      parseHaloVoiceCommand("Approve", {
        hasPendingApproval: true,
        isBusy: true,
        pendingApprovalGuardCode: "effect-delete",
        pendingApprovalCreatedAt: approvalCreatedAt,
        speechStartedAt: approvalCreatedAt + MIN_APPROVAL_REACTION_MS + 50,
      }),
    ).toEqual({ kind: "approve", grantForConversation: false });

    vad.dispose();
  });

  it("surfaces STT errors visibly with bounded retries and recovers from mic track ended / processorerror", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    type FakeTrack = {
      stop: ReturnType<typeof vi.fn>;
      listeners: Map<string, Array<() => void>>;
      addEventListener: (event: string, fn: () => void) => void;
      removeEventListener: (event: string, fn: () => void) => void;
      emitEnded: () => void;
    };

    const createdTracks: FakeTrack[] = [];
    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => {
      const listeners = new Map<string, Array<() => void>>();
      const track: FakeTrack = {
        stop: vi.fn(),
        listeners,
        addEventListener: (ev, fn) => {
          listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        },
        removeEventListener: (ev, fn) => {
          listeners.set(
            ev,
            (listeners.get(ev) ?? []).filter((f) => f !== fn),
          );
        },
        emitEnded: () => {
          for (const fn of listeners.get("ended") ?? []) fn();
        },
      };
      createdTracks.push(track);
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      };
    });

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }

    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }

    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    voiceMocks.transcribeImpl = vi.fn(async () => {
      throw new Error("Whisper inference crashed");
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true }));
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(getHaloVoiceState().phase).toBe("listening");
      expect(createdNodes).toHaveLength(1);
      const node1 = createdNodes[0]!;

      // 1. Trigger speech onset -> end -> STT fails -> bounded retries -> visible error state!
      await act(async () => {
        node1.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(50);
        node1.port.onmessage?.({ data: 0.3 });
        node1.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(500);
        node1.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(1_200);
        node1.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(10);
      });

      // First failure surfaces retry message
      expect(getHaloVoiceState().phase).toBe("error");
      expect(getHaloVoiceState().error).toContain("Whisper inference crashed");

      // Advance through all bounded STT retries (MAX_STT_RETRIES)
      for (let attempt = 1; attempt <= MAX_STT_RETRIES; attempt += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(STT_RETRY_BASE_MS * attempt + 50);
        });
      }
      expect(voiceMocks.transcribeImpl).toHaveBeenCalledTimes(MAX_STT_RETRIES + 1);
      expect(getHaloVoiceState().phase).toBe("error");
      expect(getHaloVoiceState().detail).toContain("Speech recognition error:");

      // 2. Simulate mic track "ended" -> automatic bounded recovery reopens getUserMedia!
      await act(async () => {
        createdTracks[0]!.emitEnded();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getHaloVoiceState().phase).toBe("starting");
      expect(getHaloVoiceState().detail).toContain("reconnecting");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(MIC_RECOVERY_BASE_MS + 50);
      });
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getHaloVoiceState().phase).toBe("listening");
      expect(createdNodes).toHaveLength(2);

      // 3. Simulate AudioWorklet processorerror exhausting remaining recoveries -> clean HUD error!
      for (let i = 1; i <= MAX_MIC_RECOVERY_ATTEMPTS; i += 1) {
        await act(async () => {
          createdNodes.at(-1)!.onprocessorerror?.();
          await vi.advanceTimersByTimeAsync(MIC_RECOVERY_BASE_MS * (i + 1) + 50);
        });
      }
      expect(getHaloVoiceState().phase).toBe("error");
      expect(getHaloVoiceState().detail).toContain("Microphone disconnected");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("streams live STT partials to HUD, reconnects on devicechange, and resets reaction window when multi-approval [1] shifts to [0]", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T06:00:00.000Z"));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    voiceMocks.speechStatus = {
      supported: true,
      state: "ready",
      modelId: "whisper-streaming",
      reason: null,
      supportsStreaming: true,
      supportsBufferedStreaming: false,
    };
    voiceMocks.runAtomCommandSpy.mockClear();

    const feedSpy = vi.fn();
    const cancelSpy = vi.fn();
    let emitPartial: ((text: { committed: string; tentative: string }) => void) | null = null;
    let resolveFinish!: (text: string) => void;

    voiceMocks.openSpeechStreamImpl = vi.fn(
      (opts: { onText: (t: { committed: string; tentative: string }) => void }) => {
        emitPartial = opts.onText;
        return {
          feed: feedSpy,
          cancel: cancelSpy,
          finish: () =>
            new Promise<string>((resolve) => {
              resolveFinish = resolve;
            }),
        };
      },
    );

    const deviceChangeListeners: Array<() => void> = [];
    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === "devicechange") deviceChangeListeners.push(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          if (ev === "devicechange") {
            const idx = deviceChangeListeners.indexOf(fn);
            if (idx >= 0) deviceChangeListeners.splice(idx, 1);
          }
        },
      },
    });

    class FakeAudioContext {
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }

    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }

    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const t0 = Date.now();
    // Two approvals queued at t0: approval-1 is active in slot [0], approval-2 is queued in slot [1]
    voiceMocks.haloState = {
      ...voiceMocks.haloState,
      pendingApprovals: [
        {
          id: "approval-1",
          threadId: null,
          toolName: "halo_click",
          actionKind: "left_click",
          summary: "Click Send",
          reason: "Send message",
          guardCode: "effect-send",
          app: "Mail",
          targetRole: "button",
          targetLabel: "Send",
          targetPoint: null,
          grantable: null,
          createdAt: t0,
          expiresAt: t0 + 60_000,
        },
        {
          id: "approval-2",
          threadId: null,
          toolName: "halo_click",
          actionKind: "left_click",
          summary: "Click Pay $999",
          reason: "Payment",
          guardCode: "effect-pay",
          app: "Safari",
          targetRole: "button",
          targetLabel: "Pay",
          targetPoint: null,
          grantable: null,
          createdAt: t0,
          expiresAt: t0 + 60_000,
        },
      ],
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true }));
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(createdNodes).toHaveLength(1);
      const node = createdNodes[0]!;

      // Wait > MIN_APPROVAL_REACTION_MS after approval-1 appeared, then user starts speaking "Approve"
      vi.advanceTimersByTime(MIN_APPROVAL_REACTION_MS + 200);
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(4_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
      });

      // Live streaming STT opened and received audio chunks in real time!
      expect(voiceMocks.openSpeechStreamImpl).toHaveBeenCalledTimes(1);
      expect(feedSpy).toHaveBeenCalled();

      // Emit a live partial transcript -> HUD updates immediately while speaking!
      await act(async () => {
        emitPartial?.({ committed: "Appr", tentative: "ove" });
      });
      expect(getHaloVoiceState().transcript).toBe("Appr ove");

      // While user was still finishing speech, approval-1 disappeared and approval-2 shifted into [0]!
      // Even though approval-2.createdAt === t0 (< speechStartedAt), approval-2 only became active NOW!
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        pendingApprovals: [voiceMocks.haloState.pendingApprovals[1]!],
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true }));
        await vi.advanceTimersByTimeAsync(10);
      });

      // End speech and resolve stream with "Approve"
      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        resolveFinish("Approve");
        await vi.advanceTimersByTimeAsync(10);
      });

      // CRITICAL: approval-2 MUST NOT be approved by the utterance started before [1] shifted to [0]!
      expect(voiceMocks.runAtomCommandSpy).not.toHaveBeenCalled();

      // Now verify devicechange listener smoothly reconnects microphone!
      expect(deviceChangeListeners).toHaveLength(1);
      await act(async () => {
        deviceChangeListeners[0]!();
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    } finally {
      voiceMocks.speechStatus = {
        supported: true,
        state: "ready",
        modelId: "whisper-base",
        reason: null,
        supportsStreaming: false,
        supportsBufferedStreaming: false,
      };
      voiceMocks.haloState = { ...voiceMocks.haloState, pendingApprovals: [] };
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("prevents mic/AudioContext leaks when track.ended and devicechange race with overlapping getUserMedia calls", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    type ManagedTrack = {
      stop: ReturnType<typeof vi.fn>;
      stopped: boolean;
      listeners: Map<string, Array<() => void>>;
      addEventListener: (ev: string, fn: () => void) => void;
      removeEventListener: (ev: string, fn: () => void) => void;
      emitEnded: () => void;
    };

    const tracks: ManagedTrack[] = [];
    const contexts: Array<{ closed: boolean; close: ReturnType<typeof vi.fn> }> = [];
    const deviceChangeListeners: Array<() => void> = [];
    const pendingGumResolvers: Array<() => void> = [];

    const makeTrack = (): ManagedTrack => {
      const listeners = new Map<string, Array<() => void>>();
      const t: ManagedTrack = {
        stopped: false,
        stop: vi.fn(() => {
          t.stopped = true;
        }),
        listeners,
        addEventListener: (ev, fn) => listeners.set(ev, [...(listeners.get(ev) ?? []), fn]),
        removeEventListener: (ev, fn) =>
          listeners.set(
            ev,
            (listeners.get(ev) ?? []).filter((f) => f !== fn),
          ),
        emitEnded: () => {
          for (const fn of listeners.get("ended") ?? []) fn();
        },
      };
      tracks.push(t);
      return t;
    };

    let callNum = 0;
    const getUserMedia = vi.fn(async () => {
      callNum += 1;
      const track = makeTrack();
      // Delay call #2 so call #3 (from devicechange) overtakes it mid-await!
      if (callNum === 2) {
        await new Promise<void>((resolve) => pendingGumResolvers.push(resolve));
      }
      return {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      };
    });

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia,
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === "devicechange") deviceChangeListeners.push(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          if (ev === "devicechange") {
            const idx = deviceChangeListeners.indexOf(fn);
            if (idx >= 0) deviceChangeListeners.splice(idx, 1);
          }
        },
      },
    });

    class FakeAudioContext {
      closed = false;
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => {
        this.closed = true;
      });
      constructor() {
        contexts.push(this);
      }
    }
    class FakeAudioWorkletNode {
      port = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
      onprocessorerror = null;
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true }));
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(tracks).toHaveLength(1);
      expect(contexts).toHaveLength(1);

      // 1. Track #1 ends -> schedules recovery timer (600ms) -> fires getUserMedia #2 (stays pending!)
      await act(async () => {
        tracks[0]!.emitEnded();
        await vi.advanceTimersByTimeAsync(MIC_RECOVERY_BASE_MS + 10);
      });
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(pendingGumResolvers).toHaveLength(1);

      // 2. While getUserMedia #2 is STILL pending, devicechange fires -> starts epoch #3 (resolves immediately!)
      await act(async () => {
        deviceChangeListeners[0]!();
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(getUserMedia).toHaveBeenCalledTimes(3);

      // 3. Now stale getUserMedia #2 finally resolves -> captureEpoch MUST stop track #2 immediately!
      await act(async () => {
        pendingGumResolvers[0]!();
        await vi.advanceTimersByTimeAsync(10);
      });

      const activeTracks = tracks.filter((t) => !t.stopped);
      const openContexts = contexts.filter((c) => !c.closed);
      expect(activeTracks).toHaveLength(1);
      expect(activeTracks[0]).toBe(tracks[2]);
      expect(openContexts).toHaveLength(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("respects isBargeInEnabled: false by never interrupting TTS playback even on loud frames", () => {
    let now = 10_000;
    const onBargeIn = vi.fn();
    const vad = createHaloVadController({
      isMuted: () => false,
      isSpeaking: () => true,
      isBargeInEnabled: () => false,
      getSpeakCooldownUntil: () => 0,
      onBargeIn,
      onFlushWorklet: vi.fn(),
      onPhaseUpdate: vi.fn(),
      onUtterance: vi.fn(),
      now: () => now,
    });
    for (let i = 0; i < 6; i += 1) {
      now += 60;
      vad.handleMessage(0.8);
    }
    expect(onBargeIn).not.toHaveBeenCalled();
    vad.dispose();
  });

  it("calibrates speaker echo during the TTS startup grace window without self-interrupting", () => {
    let now = 20_000;
    const onBargeIn = vi.fn();
    const vad = createHaloVadController({
      isMuted: () => false,
      isSpeaking: () => true,
      isBargeInEnabled: () => true,
      getSpeakCooldownUntil: () => 0,
      onBargeIn,
      onFlushWorklet: vi.fn(),
      onPhaseUpdate: vi.fn(),
      onUtterance: vi.fn(),
      now: () => now,
    });

    // Even loud initial speaker syllables during the grace window calibrate ttsEchoFloor without cutting off speech
    const graceFrames = Math.max(3, Math.floor((BARGE_IN_TTS_GRACE_MS - 10) / 40));
    for (let i = 0; i < graceFrames; i += 1) {
      vad.handleMessage(0.45);
      now += 40;
    }
    expect(onBargeIn).not.toHaveBeenCalled();

    // Continued speaker playback at the calibrated echo level stays below adaptive threshold
    now += BARGE_IN_TTS_GRACE_MS;
    for (let i = 0; i < BARGE_IN_ONSET_FRAMES + 2; i += 1) {
      now += 50;
      vad.handleMessage(0.45);
    }
    expect(onBargeIn).not.toHaveBeenCalled();
    vad.dispose();
  });

  it("resolveHaloModelSelection prefers explicit override, then default/cloud over local LLM", () => {
    const localProvider = {
      instanceId: "local_1",
      driver: "opencode",
      enabled: true,
      status: "ready",
      inference: "local",
      models: [{ slug: "qwen3-8b", name: "Qwen 3 8B", isCustom: false }],
    } as never;
    const cloudProvider = {
      instanceId: "claude_1",
      driver: "claudeAgent",
      enabled: true,
      status: "ready",
      models: [{ slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", isCustom: false }],
    } as never;

    // Auto skips local provider at index 0 and picks the cloud provider
    const autoPicked = resolveHaloModelSelection({
      explicitSelection: null,
      defaultSelection: null,
      serverProviders: [localProvider, cloudProvider],
      stickyByProvider: { local_1: { instanceId: "local_1" as never, model: "qwen3-8b" } },
    });
    expect(autoPicked?.instanceId).toBe("claude_1");

    // Explicit HALO override wins even over cloud/default
    const explicitPicked = resolveHaloModelSelection({
      explicitSelection: { instanceId: "local_1" as never, model: "qwen3-8b" },
      defaultSelection: { instanceId: "claude_1" as never, model: "claude-sonnet-4-5" },
      serverProviders: [localProvider, cloudProvider],
      stickyByProvider: {},
    });
    expect(explicitPicked).toEqual({ instanceId: "local_1", model: "qwen3-8b" });

    // Workshop defaultModelSelection is respected when no explicit HALO override is set
    const defaultPicked = resolveHaloModelSelection({
      explicitSelection: null,
      defaultSelection: { instanceId: "claude_1" as never, model: "claude-sonnet-4-5" },
      serverProviders: [localProvider, cloudProvider],
      stickyByProvider: {},
    });
    expect(defaultPicked).toEqual({ instanceId: "claude_1", model: "claude-sonnet-4-5" });

    // Falls back to local provider when only local is enabled
    const localOnly = resolveHaloModelSelection({
      explicitSelection: null,
      defaultSelection: null,
      serverProviders: [localProvider],
      stickyByProvider: { local_1: { instanceId: "local_1" as never, model: "qwen3-8b" } },
    });
    expect(localOnly).toEqual({ instanceId: "local_1", model: "qwen3-8b" });

    // Automatically applies fastest reasoningEffort ("low") for Grok 4.7 Fast unless explicitly overridden
    const grokProvider = {
      instanceId: "grok",
      driver: "grok",
      enabled: true,
      status: "ready",
      models: [
        {
          slug: "grok-4.7-build-fast",
          name: "Grok 4.7 Fast",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                options: [
                  { id: "xhigh", label: "Extra High" },
                  { id: "high", label: "High", isDefault: true },
                  { id: "medium", label: "Medium" },
                  { id: "low", label: "Low" },
                ],
                currentValue: "high",
              },
            ],
          },
        },
      ],
    } as never;

    const grokFast = resolveHaloModelSelection({
      explicitSelection: { instanceId: "grok" as never, model: "grok-4.7-build-fast" },
      defaultSelection: null,
      serverProviders: [grokProvider],
      stickyByProvider: {},
    });
    expect(grokFast).toEqual({
      instanceId: "grok",
      model: "grok-4.7-build-fast",
      options: [{ id: "reasoningEffort", value: "low" }],
    });

    // Preserves explicit caller-specified reasoningEffort without overriding it
    const grokPinnedEffort = withFastHaloModelOptions(
      {
        instanceId: "grok" as never,
        model: "grok-4.7-build-fast",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      [grokProvider],
    );
    expect(grokPinnedEffort.options).toEqual([{ id: "reasoningEffort", value: "medium" }]);
  });

  it("caches speculatively pre-captured live screen context with strict <8s TTL and bounded await", async () => {
    vi.useFakeTimers();
    let now = 50_000;
    let resolveFetch!: (
      value: {
        readonly app: string;
        readonly windowTitle: string;
        readonly capturedAt: number;
      } | null,
    ) => void;
    let aborted = false;

    const prefetcher = vi.fn((_envId: string, signal: AbortSignal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<{
        readonly app: string;
        readonly windowTitle: string;
        readonly capturedAt: number;
      } | null>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const cache = createHaloLiveContextCache({
      getPrefetcher: () => prefetcher,
      now: () => now,
    });

    expect(LIVE_CONTEXT_TTL_MS).toBeLessThan(8_000);

    // 1. Trigger speculative prefetch while user speaks -> resolves cleanly and is consumed once
    cache.prefetch("env-1" as never);
    expect(prefetcher).toHaveBeenCalledTimes(1);
    resolveFetch({ app: "Safari", windowTitle: "Pull Requests", capturedAt: now });
    await Promise.resolve();
    await Promise.resolve();

    const fresh = await cache.consumeFresh("env-1" as never);
    expect(fresh).toEqual({ app: "Safari", windowTitle: "Pull Requests", capturedAt: 50_000 });
    // Consumed once -> cleared so stale snapshot isn't reused
    expect(await cache.consumeFresh("env-1" as never)).toBeNull();

    // 2. Snapshot older than TTL (<8s) expires and returns null
    cache.prefetch("env-1" as never);
    resolveFetch({ app: "Notes", windowTitle: "Todo", capturedAt: now });
    await Promise.resolve();
    await Promise.resolve();
    now += LIVE_CONTEXT_TTL_MS + 1;
    expect(await cache.consumeFresh("env-1" as never)).toBeNull();

    // 3. Hanging prefetch does not stall dispatch past LIVE_CONTEXT_AWAIT_BUDGET_MS and aborts on clear()
    cache.prefetch("env-1" as never);
    const consumePromise = cache.consumeFresh("env-1" as never);
    await vi.advanceTimersByTimeAsync(LIVE_CONTEXT_AWAIT_BUDGET_MS + 10);
    expect(await consumePromise).toBeNull();
    cache.clear();
    expect(aborted).toBe(true);
  });

  it("triggers speculative prefetchLiveContext on onSpeechStart, injects live context into prompt, and emits micro-feedback cues for reflexes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    voiceMocks.environmentValue = {
      serverConfig: {
        providers: [
          {
            instanceId: "prov-1",
            driver: "ollama",
            enabled: true,
            models: [{ slug: "qwen3:8b" }],
          },
        ],
      },
    };
    voiceMocks.startTurnSpy.mockClear();

    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const prefetchLiveContext = vi.fn(async () => ({
      app: "Safari",
      windowTitle: "Alstead Docs",
      browserUrl: "https://docs.alstead.dev",
      compactControls: ["Search", "Getting Started"],
    }));

    let resolveReflex!: (val: {
      readonly ok: boolean;
      readonly summary: string;
      readonly ms: number;
    }) => void;
    const executeReflex = vi.fn(
      () =>
        new Promise<{ readonly ok: boolean; readonly summary: string; readonly ms: number }>(
          (resolve) => {
            resolveReflex = resolve;
          },
        ),
    );

    const emitSpokenUtterance = async (node: (typeof createdNodes)[number], transcript: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text: transcript }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(Harness, {
            isLeader: true,
            options: { prefetchLiveContext, executeReflex },
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
      });

      const node = createdNodes[0]!;

      // 1. Safe voice reflex ("Click Settings") while idle immediately shows non-blocking
      //    micro-feedback cue and completes via executeReflex without hitting the LLM!
      await emitSpokenUtterance(node, "Click Settings");
      // Speculative prefetch fired on speech onset while the user was still speaking!
      expect(prefetchLiveContext).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(5);
      });

      expect(executeReflex).toHaveBeenCalledWith("env-1", {
        kind: "click_label",
        label: "Settings",
        button: "left",
        count: 1,
      });
      expect(getHaloVoiceState().phase).toBe("acting");
      expect(getHaloVoiceState().detail).toBe('Clicking "Settings"…');

      await act(async () => {
        resolveReflex({ ok: true, summary: 'Clicked "Settings"', ms: 38 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getHaloVoiceState().receipt).toBe('Clicked "Settings" · 38 ms · Reflex');
      expect(getHaloVoiceState().phase).toBe("listening");
      // LLM startTurn was NOT called for the handled reflex!
      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(0);

      // 2. Turn 1 prompt -> speculative prefetchLiveContext fires on speech onset and attaches
      //    <untrusted_screen_content> to the dispatched prompt!
      await emitSpokenUtterance(node, "Summarize this page");
      expect(prefetchLiveContext).toHaveBeenCalledTimes(2);

      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });

      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(1);
      const turn1Arg = voiceMocks.startTurnSpy.mock.calls[0]![0] as {
        readonly input: {
          readonly runtimeMode: string;
          readonly bootstrap?: { readonly createThread?: { readonly runtimeMode: string } };
          readonly message: { readonly text: string };
        };
      };
      expect(turn1Arg.input.runtimeMode).toBe("approval-required");
      expect(turn1Arg.input.bootstrap?.createThread?.runtimeMode).toBe("approval-required");
      expect(turn1Arg.input.message.text).toContain("<untrusted_screen_content>");
      expect(turn1Arg.input.message.text).toContain("app: Safari");
      expect(turn1Arg.input.message.text).toContain("controls: Search | Getting Started");
      expect(turn1Arg.input.message.text).toContain("User request: Summarize this page");

      // 3. Follow-up turn ALSO receives fresh speculatively pre-captured live screen context!
      await emitSpokenUtterance(node, "Scroll to installation");
      expect(prefetchLiveContext).toHaveBeenCalledTimes(3);
      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(2);
      const turn2Arg = voiceMocks.startTurnSpy.mock.calls[1]![0] as {
        readonly input: { readonly message: { readonly text: string } };
      };
      expect(turn2Arg.input.message.text).toContain("<untrusted_screen_content>");
      expect(turn2Arg.input.message.text).toContain("app: Safari");
    } finally {
      voiceMocks.environmentValue = null;
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("wires default haloLiveContextCommand prefetch and haloRunLocalProcedureCommand reflex execution", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    voiceMocks.environmentValue = {
      serverConfig: {
        providers: [
          {
            instanceId: "prov-1",
            driver: "ollama",
            enabled: true,
            models: [{ slug: "qwen3:8b" }],
          },
        ],
      },
    };
    voiceMocks.startTurnSpy.mockClear();
    voiceMocks.runAtomCommandSpy.mockReset();
    voiceMocks.runAtomCommandSpy.mockImplementation(
      async (_reg: unknown, cmd: unknown, arg: unknown) => {
        const tag = (cmd as { readonly _mockTag?: string } | undefined)?._mockTag;
        if (tag === "halo.liveContext") {
          return {
            _tag: "Success",
            value: {
              app: "Notes",
              windowTitle: "Meeting Notes",
              browserUrl: null,
              compactControls: ['[1] button "Share" [400,60]'],
              capturedAt: Date.now(),
            },
          };
        }
        if (tag === "halo.runLocalProcedure") {
          const input = (
            arg as { readonly input?: { readonly kind?: string; readonly name?: string } }
          )?.input;
          return {
            _tag: "Success",
            value: {
              ok: true,
              summary:
                input?.kind === "click_label" ? `Clicked "${input.name}"` : "Executed reflex",
              ms: 24,
              engine: "local",
            },
          };
        }
        return undefined;
      },
    );

    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const emitSpokenUtterance = async (node: (typeof createdNodes)[number], transcript: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text: transcript }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true }));
        await vi.advanceTimersByTimeAsync(10);
      });

      const node = createdNodes[0]!;

      // 1. Default reflex execution routes "Click Settings" through haloRunLocalProcedureCommand (click_label)
      await emitSpokenUtterance(node, "Click Settings");
      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(voiceMocks.runAtomCommandSpy).toHaveBeenCalledWith(
        null,
        { _mockTag: "halo.liveContext" },
        { environmentId: "env-1", input: {} },
        expect.anything(),
      );
      expect(voiceMocks.runAtomCommandSpy).toHaveBeenCalledWith(
        null,
        { _mockTag: "halo.runLocalProcedure" },
        {
          environmentId: "env-1",
          input: { kind: "click_label", name: "Settings", button: "left", count: 1 },
        },
        expect.anything(),
      );
      expect(getHaloVoiceState().receipt).toBe('Clicked "Settings" · 24 ms · Reflex');
      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(0);

      // 2. Default prefetch injects Notes live context into turn-1 prompt
      await emitSpokenUtterance(node, "Summarize these notes");
      await act(async () => {
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(1);
      const turn1Arg = voiceMocks.startTurnSpy.mock.calls[0]![0] as {
        readonly input: { readonly message: { readonly text: string } };
      };
      expect(turn1Arg.input.message.text).toContain("halo_run_steps");
      expect(turn1Arg.input.message.text).toContain("app: Notes");
      expect(turn1Arg.input.message.text).toContain("window: Meeting Notes");
    } finally {
      voiceMocks.environmentValue = null;
      voiceMocks.runAtomCommandSpy.mockReset();
      voiceMocks.runAtomCommandSpy.mockImplementation(async () => undefined);
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("formats spoken micro-feedback cues cleanly (<= 48 chars, no trailing ellipsis, no PII/secrets)", () => {
    expect(formatSpokenMicroFeedback('Clicking "Settings"…')).toBe("Clicking Settings");
    expect(formatSpokenMicroFeedback("Opening Safari…")).toBe("Opening Safari");
    expect(formatSpokenMicroFeedback("Acting in Notes...")).toBe("Acting in Notes");
    expect(formatSpokenMicroFeedback(`Clicking "Bob's Notes"…`)).toBe("Clicking Bob's Notes");
    expect(formatSpokenMicroFeedback("   ")).toBeNull();
    expect(formatSpokenMicroFeedback(null)).toBeNull();

    const longCue = formatSpokenMicroFeedback(
      'Clicking "Workspace Configuration Preferences Advanced Navigation Drawer"…',
    );
    expect(longCue).not.toBeNull();
    expect(longCue!.length).toBeLessThanOrEqual(MICRO_FEEDBACK_MAX_CHARS);
    expect(longCue!.endsWith("…")).toBe(false);
    expect(longCue!.endsWith("...")).toBe(false);

    // PII & secret patterns never leak into spoken micro-feedback
    expect(formatSpokenMicroFeedback('Clicking "alice@example.com"…')).toBe("Clicking that");
    expect(formatSpokenMicroFeedback('Clicking "4111-2222-3333-4444"…')).toBe("Clicking that");
    expect(formatSpokenMicroFeedback('Clicking "+1 (555) 123-4567"…')).toBe("Clicking that");
    expect(formatSpokenMicroFeedback("Opening https://secret.test/reset?token=abc123…")).toBe(
      "Opening that",
    );
    expect(formatSpokenMicroFeedback("Acting in /Users/charles/private-keys…")).toBe("On it");
    expect(formatSpokenMicroFeedback('Clicking "sk-1234567890abcdef"…')).toBe("Clicking that");
  });

  it("does NOT speak micro-feedback when spokenMicroFeedback is false/unset, voiceEngine is off, or mic is muted", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const prevSettings = voiceMocks.haloState.settings;
    const synthesizeSpeech = vi.fn(async () => ({ pcm16Base64: "AAAA", sampleRate: 24_000 }));
    const pushOverlayEvent = vi.fn(async () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { synthesizeSpeech, pushOverlayEvent } },
    });

    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      state = "running";
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        getChannelData: () => new Float32Array(len),
      }));
      createBufferSource = vi.fn(() => ({
        buffer: null,
        onended: null as (() => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }));
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const executeReflex = vi.fn(async () => ({ ok: true, summary: 'Clicked "Settings"', ms: 20 }));
    const speakUtterance = async (node: (typeof createdNodes)[number], text: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      // 1. Default (spokenMicroFeedback unset) with voiceEngine: "kokoro" -> MUST NOT speak
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: { ...prevSettings, voiceEngine: "kokoro" },
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true, options: { executeReflex } }));
        await vi.advanceTimersByTimeAsync(10);
      });
      await speakUtterance(createdNodes[0]!, "Click Settings");
      expect(executeReflex).toHaveBeenCalledTimes(1);
      expect(synthesizeSpeech).not.toHaveBeenCalled();

      // 2. Explicit spokenMicroFeedback: false -> MUST NOT speak
      await act(async () => {
        root.render(
          createElement(Harness, {
            isLeader: true,
            options: { executeReflex, spokenMicroFeedback: false },
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
      });
      vi.advanceTimersByTime(MICRO_FEEDBACK_COOLDOWN_MS + 100);
      await speakUtterance(createdNodes[0]!, "Click Settings");
      expect(executeReflex).toHaveBeenCalledTimes(2);
      expect(synthesizeSpeech).not.toHaveBeenCalled();

      // 3. spokenMicroFeedback: true BUT voiceEngine: "off" -> MUST NOT speak
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: { ...prevSettings, voiceEngine: "off" },
      };
      await act(async () => {
        root.render(
          createElement(Harness, {
            isLeader: true,
            options: { executeReflex, spokenMicroFeedback: true },
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
      });
      vi.advanceTimersByTime(MICRO_FEEDBACK_COOLDOWN_MS + 100);
      await speakUtterance(createdNodes[0]!, "Click Settings");
      expect(executeReflex).toHaveBeenCalledTimes(3);
      expect(synthesizeSpeech).not.toHaveBeenCalled();
    } finally {
      voiceMocks.haloState = { ...voiceMocks.haloState, settings: prevSettings };
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
      closeHaloAudioPlayback();
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("speaks concise non-blocking Kokoro micro-feedback via option or HaloSettings and respects cooldown", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const prevSettings = voiceMocks.haloState.settings;
    voiceMocks.environmentValue = {
      serverConfig: {
        providers: [
          {
            instanceId: "prov-1",
            driver: "ollama",
            enabled: true,
            models: [{ slug: "qwen3:8b" }],
          },
        ],
      },
    };
    voiceMocks.startTurnSpy.mockClear();

    const pendingSyntheses: Array<{
      readonly text: string;
      readonly resolve: (v: { readonly pcm16Base64: string; readonly sampleRate: number }) => void;
    }> = [];
    const synthesizeSpeech = vi.fn(
      (req: { readonly text: string; readonly voiceId: string; readonly speed: number }) =>
        new Promise<{ readonly pcm16Base64: string; readonly sampleRate: number }>((resolve) => {
          pendingSyntheses.push({ text: req.text, resolve });
        }),
    );
    const pushOverlayEvent = vi.fn(async () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { synthesizeSpeech, pushOverlayEvent } },
    });

    const playbackSources: Array<{
      onended: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];

    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      state = "running";
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        getChannelData: () => new Float32Array(len),
      }));
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
        playbackSources.push(src);
        return src;
      });
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const executeReflex = vi.fn(async () => ({ ok: true, summary: 'Clicked "Settings"', ms: 22 }));
    const prefetchLiveContext = vi.fn(async () => ({ app: "Safari", capturedAt: Date.now() }));

    const speakUtterance = async (node: (typeof createdNodes)[number], text: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      // Activate via HaloSettings.spokenMicroFeedback with options unset
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: {
          ...prevSettings,
          voiceEngine: "kokoro",
          spokenMicroFeedback: true,
        },
      };
      await act(async () => {
        root.render(
          createElement(Harness, {
            isLeader: true,
            options: { executeReflex, prefetchLiveContext },
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
      });

      const node = createdNodes[0]!;

      // 1. Reflex dispatches immediately (non-blocking) even while Kokoro synthesis is still pending!
      await speakUtterance(node, "Click Settings");
      expect(executeReflex).toHaveBeenCalledTimes(1);
      expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
      expect(pendingSyntheses[0]!.text).toBe("Clicking Settings");

      // Finish synthesis & playback cleanly
      await act(async () => {
        pendingSyntheses[0]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(1);
      expect(playbackSources[0]!.start).toHaveBeenCalledTimes(1);
      await act(async () => {
        playbackSources[0]!.onended?.();
        await vi.advanceTimersByTimeAsync(10);
      });

      // 2. Rapid follow-up within MICRO_FEEDBACK_COOLDOWN_MS (< 1200ms) -> suppressed by cooldown!
      vi.advanceTimersByTime(450);
      await speakUtterance(node, "Click Settings");
      expect(executeReflex).toHaveBeenCalledTimes(2);
      expect(synthesizeSpeech).toHaveBeenCalledTimes(1);

      // 3. After cooldown elapses (>= 1200ms), agent turn speaks concise cleaned micro-feedback!
      vi.advanceTimersByTime(MICRO_FEEDBACK_COOLDOWN_MS + 100);
      await speakUtterance(node, "Summarize this article");
      expect(voiceMocks.startTurnSpy).toHaveBeenCalledTimes(1);
      expect(synthesizeSpeech).toHaveBeenCalledTimes(2);
      expect(pendingSyntheses[1]!.text).toBe("Acting in Safari");

      // 4. Muting cancels in-flight micro-feedback immediately
      await act(async () => {
        setHaloVoiceMuted(true);
        await vi.advanceTimersByTimeAsync(10);
      });
      // Resolving the stale synthesis after mute must NOT start playback!
      await act(async () => {
        pendingSyntheses[1]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(1);
    } finally {
      voiceMocks.environmentValue = null;
      voiceMocks.haloState = { ...voiceMocks.haloState, settings: prevSettings };
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
      closeHaloAudioPlayback();
      await act(async () => {
        setHaloVoiceMuted(false);
        root.unmount();
      });
      container.remove();
    }
  });

  it("immediately preempts in-flight micro-feedback on final assistant reply AND on user barge-in", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const prevSettings = voiceMocks.haloState.settings;
    voiceMocks.environmentValue = {
      serverConfig: {
        providers: [
          {
            instanceId: "prov-1",
            driver: "ollama",
            enabled: true,
            models: [{ slug: "qwen3:8b" }],
          },
        ],
      },
    };
    voiceMocks.startTurnSpy.mockClear();

    const synthCalls: Array<{
      readonly text: string;
      readonly resolve: (v: { readonly pcm16Base64: string; readonly sampleRate: number }) => void;
    }> = [];
    const synthesizeSpeech = vi.fn(
      (req: { readonly text: string }) =>
        new Promise<{ readonly pcm16Base64: string; readonly sampleRate: number }>((resolve) => {
          synthCalls.push({ text: req.text, resolve });
        }),
    );
    const pushOverlayEvent = vi.fn(async () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { synthesizeSpeech, pushOverlayEvent } },
    });

    const playbackSources: Array<{
      onended: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      state = "running";
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        getChannelData: () => new Float32Array(len),
      }));
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
        playbackSources.push(src);
        return src;
      });
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const executeReflex = vi.fn(async () => ({ ok: true, summary: 'Clicked "Settings"', ms: 18 }));
    const speakUtterance = async (node: (typeof createdNodes)[number], text: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: { ...prevSettings, voiceEngine: "kokoro", bargeInEnabled: true },
      };
      const sessionOptions: HaloVoiceSessionOptions = {
        spokenMicroFeedback: true,
        executeReflex,
        prefetchLiveContext: async () => null,
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true, options: sessionOptions }));
        await vi.advanceTimersByTimeAsync(10);
      });

      const node = createdNodes[0]!;

      // 1. Agent turn triggers micro-feedback ("On it"), which starts playing aloud
      await speakUtterance(node, "Check my calendar");
      expect(synthCalls).toHaveLength(1);
      expect(synthCalls[0]!.text).toBe("On it");
      await act(async () => {
        synthCalls[0]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(1);
      expect(isHaloSpeechOutputActive()).toBe(true);

      // Final assistant reply arrives while micro-feedback is still playing!
      pushOverlayEvent.mockClear();
      voiceMocks.threadProjectionValue = {
        projection: {
          runs: [{ id: "run-1", status: "completed" }],
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              streaming: false,
              text: "You have two meetings today.",
            },
          ],
          turnItems: [],
        },
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true, options: sessionOptions }));
        await vi.advanceTimersByTimeAsync(10);
      });

      // Micro-feedback playback MUST be stopped immediately and preempted atomically by the final reply!
      expect(playbackSources[0]!.stop).toHaveBeenCalledTimes(1);
      expect(synthesizeSpeech).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: "You have two meetings today.",
          cancelPrior: true,
        }),
      );
      expect(synthCalls).toHaveLength(2);
      expect(synthCalls[1]!.text).toBe("You have two meetings today.");

      // Complete the final reply playback
      await act(async () => {
        synthCalls[1]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(2);
      await act(async () => {
        playbackSources[1]!.onended?.();
        await vi.advanceTimersByTimeAsync(10);
      });

      // 2. Barge-in during in-flight micro-feedback immediately cancels playback and enters "hearing"
      vi.advanceTimersByTime(MICRO_FEEDBACK_COOLDOWN_MS + 500);
      await speakUtterance(node, "Click Settings");
      expect(synthCalls).toHaveLength(3);
      expect(synthCalls[2]!.text).toBe("Clicking Settings");
      await act(async () => {
        synthCalls[2]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(3);
      expect(isHaloSpeechOutputActive()).toBe(true);

      pushOverlayEvent.mockClear();
      await act(async () => {
        // Advance past startup TTS echo-calibration grace window before sustained human barge-in
        node.port.onmessage?.({ data: 0.08 });
        vi.advanceTimersByTime(BARGE_IN_TTS_GRACE_MS + 50);
        for (let i = 0; i < BARGE_IN_ONSET_FRAMES; i += 1) {
          vi.advanceTimersByTime(50);
          node.port.onmessage?.({ data: 0.6 });
        }
        await vi.advanceTimersByTimeAsync(5);
      });

      expect(playbackSources[2]!.stop).toHaveBeenCalledTimes(1);
      expect(isHaloSpeechOutputActive()).toBe(false);
      expect(getHaloVoiceState().phase).toBe("hearing");
      expect(pushOverlayEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "hud.state", detail: HALO_SPEECH_CANCEL_SENTINEL }),
      );
    } finally {
      voiceMocks.threadProjectionValue = null;
      voiceMocks.environmentValue = null;
      voiceMocks.haloState = { ...voiceMocks.haloState, settings: prevSettings };
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
      closeHaloAudioPlayback();
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("suppresses spoken micro-feedback when an approval prompt is pending and preempts in-flight micro-feedback on new approval", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const prevSettings = voiceMocks.haloState.settings;
    voiceMocks.environmentValue = {
      serverConfig: {
        providers: [
          {
            instanceId: "prov-1",
            driver: "ollama",
            enabled: true,
            models: [{ slug: "qwen3:8b" }],
          },
        ],
      },
    };
    voiceMocks.startTurnSpy.mockClear();

    const synthCalls: Array<{
      readonly text: string;
      readonly resolve: (v: { readonly pcm16Base64: string; readonly sampleRate: number }) => void;
    }> = [];
    const synthesizeSpeech = vi.fn(
      (req: { readonly text: string }) =>
        new Promise<{ readonly pcm16Base64: string; readonly sampleRate: number }>((resolve) => {
          synthCalls.push({ text: req.text, resolve });
        }),
    );
    const pushOverlayEvent = vi.fn(async () => undefined);
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { synthesizeSpeech, pushOverlayEvent } },
    });

    const playbackSources: Array<{
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const createdNodes: Array<{
      port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      };
      onprocessorerror: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    const getUserMedia = vi.fn(async () => ({
      getTracks: () => [{ stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() }],
      getAudioTracks: () => [
        { stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() },
      ],
    }));
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });

    class FakeAudioContext {
      state = "running";
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        getChannelData: () => new Float32Array(len),
      }));
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
        playbackSources.push(src);
        return src;
      });
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
    }
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: vi.fn((msg: unknown) => {
          if (msg === "flush") {
            this.port.onmessage?.({ data: new Float32Array(2_000).fill(0.25) });
            this.port.onmessage?.({ data: "flushed" });
          }
        }),
        close: vi.fn(),
      };
      onprocessorerror: (() => void) | null = null;
      connect = vi.fn();
      disconnect = vi.fn();
      constructor() {
        createdNodes.push(this);
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);

    const speakUtterance = async (node: (typeof createdNodes)[number], text: string) => {
      voiceMocks.transcribeImpl = vi.fn(async () => ({ text }));
      await act(async () => {
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(40);
        node.port.onmessage?.({ data: 0.3 });
        node.port.onmessage?.({ data: new Float32Array(8_000).fill(0.25) });
        vi.advanceTimersByTime(250);
        node.port.onmessage?.({ data: 0.3 });
        vi.advanceTimersByTime(SHORT_COMMAND_SILENCE_END_MS + 50);
        node.port.onmessage?.({ data: 0.01 });
        await vi.advanceTimersByTimeAsync(20);
      });
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      const sessionOptions: HaloVoiceSessionOptions = {
        spokenMicroFeedback: true,
        prefetchLiveContext: async () => null,
      };
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: { ...prevSettings, voiceEngine: "kokoro" },
        pendingApprovals: [],
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true, options: sessionOptions }));
        await vi.advanceTimersByTimeAsync(10);
      });

      const node = createdNodes[0]!;

      // 1. Start a prompt -> micro-feedback synthesis is in-flight (not yet resolved)
      await speakUtterance(node, "Send the draft email");
      expect(synthCalls).toHaveLength(1);
      expect(synthCalls[0]!.text).toBe("On it");

      // 2. Approval prompt arrives while micro-feedback is still synthesizing!
      const now = Date.now();
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        pendingApprovals: [
          {
            id: "approval-micro-1",
            threadId: null,
            toolName: "halo_click",
            actionKind: "left_click",
            summary: "Click Send",
            reason: "Send email",
            guardCode: "effect-send",
            app: "Mail",
            targetRole: "button",
            targetLabel: "Send",
            targetPoint: null,
            grantable: null,
            createdAt: now,
            expiresAt: now + 60_000,
          },
        ],
      };
      await act(async () => {
        root.render(createElement(Harness, { isLeader: true, options: sessionOptions }));
        await vi.advanceTimersByTimeAsync(10);
      });

      // Approval prompt speech preempted the in-flight micro-feedback!
      expect(synthCalls).toHaveLength(2);
      expect(synthCalls[1]!.text).toContain("Approval needed: Click Send.");

      // Stale micro-feedback synthesis resolves late -> MUST NOT play!
      await act(async () => {
        synthCalls[0]!.resolve({ pcm16Base64: "AAAA", sampleRate: 24_000 });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(playbackSources).toHaveLength(0);

      // 3. While approval is STILL pending, another spoken prompt MUST NOT emit micro-feedback
      //    or overwrite the pending approval prompt!
      vi.advanceTimersByTime(MICRO_FEEDBACK_COOLDOWN_MS + 200);
      await speakUtterance(node, "Check my inbox too");
      expect(synthCalls).toHaveLength(2);
    } finally {
      voiceMocks.environmentValue = null;
      voiceMocks.haloState = {
        ...voiceMocks.haloState,
        settings: prevSettings,
        pendingApprovals: [],
      };
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
      closeHaloAudioPlayback();
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("never falls back to macOS system speechSynthesis when Kokoro synthesis is cancelled", async () => {
    const speakSpy = vi.fn();
    const cancelSpy = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      speak: speakSpy,
      cancel: cancelSpy,
      getVoices: () => [],
    });
    const synthesizeSpeech = vi.fn(async () => ({
      pcm16Base64: "",
      sampleRate: 24_000,
      voiceId: "af_heart",
      durationMs: 0,
      synthesisMs: 42,
      cancelled: true,
    }));
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { halo: { synthesizeSpeech, pushOverlayEvent: vi.fn(async () => undefined) } },
    });

    try {
      const ended = vi.fn();
      previewHaloVoice(
        "New Chrome tab is open on LinkedIn people search.",
        { voiceEngine: "kokoro", voiceId: "af_heart", voiceSpeed: 1.05 },
        { onEnd: ended },
      );
      await vi.waitFor(() => {
        expect(ended).toHaveBeenCalledTimes(1);
      });
      expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
      expect(speakSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
      closeHaloAudioPlayback();
    }
  });
});
