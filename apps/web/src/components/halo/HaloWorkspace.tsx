import {
  HALO_VOICE_PRESETS,
  type DesktopHaloVoiceStatus,
  type EnvironmentId,
  type HaloApprovalMode,
  type HaloEventLogEntry,
  type HaloGrant,
  type HaloPendingApproval,
  type HaloStatus,
  type HaloTestScreenshotResult,
  type HaloVoiceEngine,
  type HaloVoicePresetId,
  type HaloWorkflow,
  type InferenceServerSnapshot,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
} from "@alstead/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@alstead/contracts/settings";
import { createModelSelection } from "@alstead/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  AlertTriangleIcon,
  CameraIcon,
  CheckCircle2Icon,
  CpuIcon,
  EraserIcon,
  ExternalLinkIcon,
  FocusIcon,
  LockIcon,
  MicIcon,
  MicOffIcon,
  OctagonXIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  Volume2Icon,
  VolumeXIcon,
  XCircleIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import {
  useHalo,
  type HaloController,
  type HaloPermissionSettingsTarget,
} from "../../hooks/useHalo";
import {
  cancelHaloSpeechOutput,
  isLocalServerProvider,
  previewHaloVoice,
  resolveHaloModelSelection,
  toggleHaloVoiceMute,
  triggerHaloWorkflow,
  useHaloVoiceState,
} from "../../hooks/useHaloVoice";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { cn, isMacPlatform } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { WorkspaceBackButton } from "../WorkspaceBackButton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Kbd, KbdGroup } from "../ui/kbd";
import { SidebarInset } from "../ui/sidebar";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { HaloGrounderCard, type HaloGrounderTestLocateHandler } from "./HaloGrounderCard";
import { HaloIcon, HaloStatusDot } from "./HaloIcon";

const EMPTY_INFERENCE_SERVERS: ReadonlyArray<InferenceServerSnapshot> = [];

const primaryInferenceServersAtom = Atom.make((get): ReadonlyArray<InferenceServerSnapshot> => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) {
    return EMPTY_INFERENCE_SERVERS;
  }
  return get(serverEnvironment.inferenceServersValueAtom(environmentId)) ?? EMPTY_INFERENCE_SERVERS;
}).pipe(Atom.withLabel("halo-primary-inference-servers"));

const STATUS_META: Record<
  HaloStatus,
  {
    readonly label: string;
    readonly variant: "secondary" | "success" | "warning" | "error" | "info";
  }
> = {
  disarmed: { label: "Disarmed", variant: "secondary" },
  armed: { label: "Armed", variant: "success" },
  acting: { label: "Acting", variant: "success" },
  awaiting_approval: { label: "Awaiting Approval", variant: "warning" },
  user_takeover: { label: "User Takeover", variant: "warning" },
  error: { label: "Error", variant: "error" },
};

function formatCountdown(expiresAt: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  if (remainingSec < 60) {
    return `${remainingSec}s`;
  }
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatDurationSince(sinceMs: number, nowMs: number): string {
  const elapsedSec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (elapsedSec < 60) {
    return `${elapsedSec}s`;
  }
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  return `${mins}m ${secs}s`;
}

function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function verdictBadgeVariant(
  verdict: string | undefined,
): "success" | "warning" | "error" | "secondary" | "info" {
  if (!verdict) return "secondary";
  const normalized = verdict.toLowerCase();
  if (normalized === "allow" || normalized === "allowed" || normalized === "ok") {
    return "success";
  }
  if (
    normalized === "confirm" ||
    normalized === "prompt" ||
    normalized === "pending" ||
    normalized === "takeover"
  ) {
    return "warning";
  }
  if (
    normalized === "deny" ||
    normalized === "denied" ||
    normalized === "refuse" ||
    normalized === "refused" ||
    normalized === "block" ||
    normalized === "blocked" ||
    normalized === "error" ||
    normalized === "killed"
  ) {
    return "error";
  }
  return "info";
}

function useSecondTick(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const immediate = window.setTimeout(() => setNowMs(Date.now()), 0);
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [active]);
  return nowMs;
}

type BooleanHaloSettingKey =
  | "incognitoShield"
  | "secretRedaction"
  | "promptInjectionGuard"
  | "observationBoundActions"
  | "bargeInEnabled"
  | "spokenMicroFeedback"
  | "observeAfterAction"
  | "coordinateRuler"
  | "setOfMark"
  | "compactScreenshots"
  | "interactiveAxOnly"
  | "browserFastPath"
  | "overlayEnabled"
  | "includeInLeanProfile";

const ACTION_BUDGET_PRESETS = [40, 80, 150, 300] as const;
const CIRCUIT_BREAKER_PRESETS = [3, 5, 8, 12] as const;

interface SettingToggleDescriptor {
  readonly key: BooleanHaloSettingKey;
  readonly label: string;
  readonly description: string;
}

const EXECUTION_SETTINGS: ReadonlyArray<SettingToggleDescriptor> = [
  {
    key: "incognitoShield",
    label: "Incognito & Private Window Shield",
    description:
      "Blocks reading or controlling Incognito, Private Browsing, InPrivate, and Tor windows, and masks private window titles.",
  },
  {
    key: "secretRedaction",
    label: "Screen Secret Redaction",
    description:
      "Redacts API keys, JWTs, bearer tokens, passwords, OTPs, card numbers, and runtime env secrets before screen text reaches any LLM.",
  },
  {
    key: "promptInjectionGuard",
    label: "Indirect Prompt-Injection Guard",
    description:
      "Detects on-screen prompt injection (including zero-width obfuscation) and escalates tainted windows to explicit human approval.",
  },
  {
    key: "observationBoundActions",
    label: "Observation-Bound Actions (Anti-Drift Guard)",
    description:
      "Binds every click, drag, scroll, type, and key action to the latest observed window, URL, and display state — rejecting drifted actions before firing.",
  },
  {
    key: "bargeInEnabled",
    label: "Mid-Sentence Voice Barge-In",
    description:
      "Lets you speak over HALO mid-sentence to immediately interrupt speech playback and capture your new command.",
  },
  {
    key: "spokenMicroFeedback",
    label: "Spoken Kokoro Micro-Feedback Cues",
    description:
      "Speaks brief non-blocking Kokoro action cues when hands-free voice commands start executing (opt-in).",
  },
  {
    key: "observeAfterAction",
    label: "Post-action now: AX verification (150 ms)",
    description:
      "Appends a concise post-action Accessibility state readout after acting tools so agents verify UI transitions.",
  },
  {
    key: "coordinateRuler",
    label: "Coordinate ruler border (for Grok / local VLMs)",
    description:
      "Draws a pixel coordinate ruler frame around captured screenshots to sharpen coordinate grounding.",
  },
  {
    key: "setOfMark",
    label: "Set-of-Mark numbered screenshot overlays",
    description:
      "Draws numbered [1..N] bounding-box tags onto screenshots with a compact control legend so vision models can click by controlIndex.",
  },
  {
    key: "compactScreenshots",
    label: "Compact screenshots (1280px max edge)",
    description:
      "Caps default halo_screenshot captures to 1280px max edge for 3–5× faster local VLM prefill unless fullRes: true is requested.",
  },
  {
    key: "interactiveAxOnly",
    label: "Interactive-only Accessibility tree filtering",
    description:
      "Compresses halo_ax_tree down to deduplicated interactive controls (dropping layout containers) to save LLM context tokens.",
  },
  {
    key: "browserFastPath",
    label: "Browser Apple Events fast path (Chrome / Safari)",
    description:
      "Enables compiled NSAppleScript fast-path read/find/click tools for Safari and Chromium-family browsers.",
  },
  {
    key: "overlayEnabled",
    label: "Click-through Ink overlay & non-focus Approval HUD",
    description:
      "Renders the native click-through pointer trail, teaching shapes, and non-focus-stealing confirmation HUD.",
  },
  {
    key: "includeInLeanProfile",
    label: "Include core HALO tools in Lean model profile",
    description:
      "Exposes core HALO desktop vision and interaction tools even when a session runs under the lean MCP profile.",
  },
];

export interface HaloListeningModelSummary {
  readonly name: string;
  readonly installed: boolean;
}

export interface HaloWorkspaceProps {
  /** Optional injected controller for deterministic tests. */
  readonly controller?: HaloController;
  /** Optional navigation handler to open Settings → Voice. */
  readonly onOpenVoiceSettings?: () => void;
  /** Optional active speech-to-text model summary. */
  readonly listeningModel?: HaloListeningModelSummary | null;
  /** Optional primary environment id for model picker metadata. */
  readonly environmentId?: EnvironmentId | null;
  /** Optional configured server providers for choosing HALO's decision LLM. */
  readonly serverProviders?: ReadonlyArray<ServerProvider>;
  /** Optional Workshop default model selection used when HALO is set to Auto. */
  readonly defaultModelSelection?: ModelSelection | null;
  /** Optional unified settings used to resolve provider instance display metadata. */
  readonly providerSettings?: UnifiedSettings | null;
  /** Optional handler to open provider settings from the model picker. */
  readonly onOpenProviderSettings?: (instanceId: ProviderInstanceId) => void;
  /** Optional registered inference server snapshots (defaults to live primary environment servers). */
  readonly inferenceServers?: ReadonlyArray<InferenceServerSnapshot>;
  /** Optional Phase 2 test-locate RPC callback for the Visual Grounder panel. */
  readonly onTestLocate?: HaloGrounderTestLocateHandler;
}

const APPROVAL_MODE_OPTIONS: ReadonlyArray<{
  readonly id: HaloApprovalMode;
  readonly label: string;
  readonly badge: string;
  readonly detail: string;
}> = [
  {
    id: "hands_free",
    label: "Hands-Free (Auto-Approve)",
    badge: "Hands-Free",
    detail:
      "Runs desktop actions automatically without clicking Approve. Locked screens, password fields, Incognito Shield, and custom hands-off apps stay protected.",
  },
  {
    id: "balanced",
    label: "Balanced",
    badge: "Balanced",
    detail:
      "Auto-approves routine clicks, typing, and reads; prompts only for sends, deletes, payments, credentials, and OS permissions.",
  },
  {
    id: "strict",
    label: "Strict (Fail-Closed)",
    badge: "Fail-Closed Strict",
    detail:
      "Prompts for explicit human confirmation on every unverified target, protected app, or consequential action.",
  },
];

const APPROVAL_MODE_BADGE_MAP: Readonly<Record<HaloApprovalMode, string>> = {
  hands_free: "Hands-Free",
  balanced: "Balanced",
  strict: "Fail-Closed Strict",
};

const VOICE_SPEED_PRESETS = [0.9, 1.0, 1.05, 1.15, 1.25] as const;

const VOICE_ENGINE_OPTIONS: ReadonlyArray<{
  readonly id: HaloVoiceEngine;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    id: "kokoro",
    label: "Local Neural (Kokoro 82M)",
    detail: "Bundled offline studio voice",
  },
  {
    id: "system",
    label: "macOS System Voice",
    detail: "Uses Apple built-in speech",
  },
  {
    id: "off",
    label: "Muted (HUD only)",
    detail: "Silent visual feedback only",
  },
];

export function HaloWorkspace({
  controller,
  onOpenVoiceSettings,
  listeningModel,
  environmentId,
  serverProviders,
  defaultModelSelection,
  providerSettings,
  onOpenProviderSettings,
  inferenceServers,
  onTestLocate,
}: HaloWorkspaceProps = {}) {
  const liveController = useHalo();
  const liveInferenceServers = useAtomValue(primaryInferenceServersAtom);
  const halo = controller ?? liveController;
  return (
    <HaloWorkspaceView
      halo={halo}
      onOpenVoiceSettings={onOpenVoiceSettings}
      listeningModel={listeningModel}
      environmentId={environmentId ?? null}
      serverProviders={serverProviders ?? []}
      defaultModelSelection={defaultModelSelection ?? null}
      providerSettings={providerSettings ?? null}
      onOpenProviderSettings={onOpenProviderSettings}
      inferenceServers={inferenceServers ?? liveInferenceServers}
      onTestLocate={onTestLocate}
    />
  );
}

function HaloWorkspaceView({
  halo,
  onOpenVoiceSettings,
  listeningModel,
  environmentId,
  serverProviders,
  defaultModelSelection,
  providerSettings,
  onOpenProviderSettings,
  inferenceServers,
  onTestLocate,
}: {
  readonly halo: HaloController;
  readonly onOpenVoiceSettings?: (() => void) | undefined;
  readonly listeningModel?: HaloListeningModelSummary | null | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly serverProviders: ReadonlyArray<ServerProvider>;
  readonly defaultModelSelection: ModelSelection | null;
  readonly providerSettings: UnifiedSettings | null;
  readonly onOpenProviderSettings?: ((instanceId: ProviderInstanceId) => void) | undefined;
  readonly inferenceServers: ReadonlyArray<InferenceServerSnapshot>;
  readonly onTestLocate?: HaloGrounderTestLocateHandler | undefined;
}) {
  const { state, connected, busyAction, error } = halo;
  const voice = useHaloVoiceState();
  const [testFrame, setTestFrame] = useState<HaloTestScreenshotResult | null>(null);
  const [handsOffDraft, setHandsOffDraft] = useState("");
  const [workflowNameDraft, setWorkflowNameDraft] = useState("");
  const [workflowPromptDraft, setWorkflowPromptDraft] = useState("");
  const [voiceRuntimeStatus, setVoiceRuntimeStatus] = useState<DesktopHaloVoiceStatus | null>(null);
  const [previewingVoice, setPreviewingVoice] = useState(false);
  const handsOffInputId = useId();
  const handsOffHintId = useId();
  const workflowNameInputId = useId();
  const workflowPromptInputId = useId();

  useEffect(() => {
    if (typeof window === "undefined" || !window.desktopBridge?.halo?.getVoiceStatus) {
      return;
    }
    let cancelled = false;
    void window.desktopBridge.halo
      .getVoiceStatus()
      .then((status) => {
        if (!cancelled) setVoiceRuntimeStatus(status);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      if (previewingVoice) {
        cancelHaloSpeechOutput();
      }
    },
    [previewingVoice],
  );

  const needsLiveTick =
    state.pendingApprovals.length > 0 || state.activeGrants.length > 0 || state.lease !== null;
  const nowMs = useSecondTick(needsLiveTick);

  const statusMeta = STATUS_META[state.status];
  const isArmedOrActive =
    state.armed ||
    state.status === "armed" ||
    state.status === "acting" ||
    state.status === "awaiting_approval";

  const orderedEvents = useMemo(() => state.recentEvents.toReversed(), [state.recentEvents]);

  const { checkPermissions } = halo;
  const autoCheckedRef = useRef(false);

  useEffect(() => {
    if (!connected) {
      autoCheckedRef.current = false;
      return;
    }
    if (
      state.supported &&
      state.helperAvailable &&
      state.permissions.checkedAt === null &&
      !autoCheckedRef.current &&
      busyAction === null
    ) {
      autoCheckedRef.current = true;
      void checkPermissions();
    }
  }, [
    busyAction,
    checkPermissions,
    connected,
    state.helperAvailable,
    state.permissions.checkedAt,
    state.supported,
  ]);

  const controlsDisabled = !connected || busyAction !== null;
  const isMacHost =
    state.platform === "darwin" ||
    (state.platform === "unknown" &&
      isMacPlatform(typeof navigator !== "undefined" ? navigator.platform : ""));
  const isWindowsHost =
    state.platform === "win32" ||
    (state.platform === "unknown" &&
      !isMacHost &&
      typeof navigator !== "undefined" &&
      /win/i.test(navigator.platform));
  const killShortcutLabel = isMacHost ? "⌘ Shift Esc" : "Ctrl+Alt+Esc";
  const hostOsLabel = isMacHost ? "macOS" : isWindowsHost ? "Windows" : "desktop";
  const executionSettings = useMemo(
    () =>
      EXECUTION_SETTINGS.map((setting) => {
        if (setting.key !== "browserFastPath" || isMacHost) {
          return setting;
        }
        return {
          ...setting,
          label: "Browser automation fast path (Edge / Chrome)",
          description:
            "Enables fast-path read/find/click tools when automating Chromium-family browsers.",
        };
      }),
    [isMacHost],
  );
  const voiceEngineOptions = useMemo(
    () =>
      VOICE_ENGINE_OPTIONS.map((option) => {
        if (option.id !== "system") return option;
        return isMacHost
          ? option
          : isWindowsHost
            ? {
                id: option.id,
                label: "Windows System Voice",
                detail: "Uses Windows built-in speech synthesis",
              }
            : {
                id: option.id,
                label: "System Voice",
                detail: "Uses OS built-in speech synthesis",
              };
      }),
    [isMacHost, isWindowsHost],
  );
  const resolvedDecisionModel = useMemo(
    () =>
      resolveHaloModelSelection({
        explicitSelection: state.settings.modelSelection,
        defaultSelection: defaultModelSelection,
        serverProviders,
        stickyByProvider: {},
      }),
    [defaultModelSelection, serverProviders, state.settings.modelSelection],
  );
  const decisionInstanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(serverProviders),
          providerSettings ?? DEFAULT_UNIFIED_SETTINGS,
          null,
        ),
      ),
    [providerSettings, serverProviders],
  );
  const activeDecisionInstanceId =
    resolvedDecisionModel?.instanceId ?? decisionInstanceEntries[0]?.instanceId ?? null;
  const activeDecisionModel = resolvedDecisionModel?.model ?? "";
  const activeDecisionProvider = useMemo(
    () =>
      activeDecisionInstanceId
        ? serverProviders.find((entry) => entry.instanceId === activeDecisionInstanceId)
        : undefined,
    [activeDecisionInstanceId, serverProviders],
  );
  const decisionModelOptionsByInstance = useMemo(
    () =>
      activeDecisionInstanceId
        ? getCustomModelOptionsByInstance(
            providerSettings ?? DEFAULT_UNIFIED_SETTINGS,
            serverProviders,
            activeDecisionInstanceId,
            activeDecisionModel,
          )
        : new Map(),
    [activeDecisionInstanceId, activeDecisionModel, providerSettings, serverProviders],
  );
  const hasEnabledProvider = decisionInstanceEntries.some(
    (entry) => entry.enabled && entry.isAvailable,
  );
  const permissionsChecked = state.permissions.checkedAt !== null;
  const missingRequiredPermissions =
    !state.helperAvailable ||
    (permissionsChecked &&
      (!state.permissions.accessibility || !state.permissions.screenRecording));
  const armDisabled =
    !connected ||
    !state.supported ||
    busyAction === "setArmed" ||
    (!state.armed && missingRequiredPermissions);
  const canOpenDesktopSettings =
    typeof window !== "undefined" && Boolean(window.desktopBridge?.halo);
  const defaultPermissionSettingsTarget: HaloPermissionSettingsTarget = !state.permissions
    .accessibility
    ? "accessibility"
    : !state.permissions.screenRecording
      ? "screen-recording"
      : "accessibility";

  const handleToggleArmed = () => {
    void halo.setArmed(!state.armed);
  };

  const handleEmergencyStop = () => {
    void halo.kill({ disarm: true, reason: "ui_emergency_stop" });
  };

  const handleTestScreenshot = async () => {
    const result = await halo.testScreenshot({
      quick: true,
      ruler: state.settings.coordinateRuler,
    });
    if (result) {
      setTestFrame(result);
    }
  };

  const handleToggleSetting = (key: BooleanHaloSettingKey, nextValue: boolean) => {
    void halo.updateSettings({ [key]: nextValue });
  };

  const handleSelectApprovalMode = (approvalMode: HaloApprovalMode) => {
    void halo.updateSettings({ approvalMode });
  };

  const handleSelectDecisionModel = (instanceId: ProviderInstanceId, model: string) => {
    void halo.updateSettings({
      modelSelection: createModelSelection(instanceId, model),
    });
  };

  const handleResetDecisionModel = () => {
    void halo.updateSettings({ modelSelection: null });
  };

  const handleSelectVoiceEngine = (voiceEngine: HaloVoiceEngine) => {
    cancelHaloSpeechOutput();
    setPreviewingVoice(false);
    void halo.updateSettings({ voiceEngine });
  };

  const handleSelectVoicePreset = (voiceId: HaloVoicePresetId) => {
    void halo.updateSettings({ voiceId });
  };

  const handleSelectVoiceSpeed = (voiceSpeed: number) => {
    void halo.updateSettings({ voiceSpeed });
  };

  const handlePreviewVoice = () => {
    if (previewingVoice) {
      cancelHaloSpeechOutput();
      setPreviewingVoice(false);
      return;
    }
    const preset = HALO_VOICE_PRESETS.find((p) => p.id === state.settings.voiceId);
    const deviceTarget = isMacHost ? "your Mac" : "your computer";
    const sampleText =
      state.settings.voiceEngine === "kokoro" && preset
        ? `HALO is armed and ready with ${preset.name}. Just speak to control ${deviceTarget}.`
        : `HALO is armed and ready. Just speak to control ${deviceTarget}.`;
    setPreviewingVoice(true);
    previewHaloVoice(
      sampleText,
      {
        voiceEngine: state.settings.voiceEngine,
        voiceId: state.settings.voiceId,
        voiceSpeed: state.settings.voiceSpeed,
      },
      {
        onEnd: () => setPreviewingVoice(false),
      },
    );
  };

  const handleAddHandsOffApp = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = handsOffDraft.trim();
    if (!trimmed) return;
    const exists = state.settings.customHandsOffApps.some(
      (app) => app.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setHandsOffDraft("");
      return;
    }
    const nextApps = [...state.settings.customHandsOffApps, trimmed];
    setHandsOffDraft("");
    void halo.updateSettings({ customHandsOffApps: nextApps });
  };

  const handleRemoveHandsOffApp = (appName: string) => {
    const nextApps = state.settings.customHandsOffApps.filter((app) => app !== appName);
    void halo.updateSettings({ customHandsOffApps: nextApps });
  };

  const handleSaveWorkflow = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleanName = workflowNameDraft.trim();
    const cleanPrompt = workflowPromptDraft.trim();
    if (!cleanName || !cleanPrompt) return;
    setWorkflowNameDraft("");
    setWorkflowPromptDraft("");
    void halo.saveWorkflow({ name: cleanName, prompt: cleanPrompt });
  };

  const handleRunWorkflow = (workflow: HaloWorkflow) => {
    triggerHaloWorkflow(workflow);
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader
          electron={isElectron}
          className="border-b border-border/60 bg-background"
        >
          <WorkspaceBackButton />
          <WorkspaceBreadcrumb ariaLabel="HALO" className="min-w-0 flex-1 overflow-hidden">
            <WorkspaceBreadcrumbItem current>
              <span className="inline-flex items-center gap-1.5 truncate">
                <HaloIcon className="size-4 text-foreground" />
                <span className="truncate font-medium">HALO</span>
              </span>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            <KbdGroup className="hidden sm:inline-flex">
              <Kbd>Esc × 2</Kbd>
              <Kbd>{killShortcutLabel}</Kbd>
            </KbdGroup>
            <Badge variant={statusMeta.variant} size="default" data-testid="halo-header-status">
              <HaloStatusDot
                status={state.status}
                armed={state.armed}
                pendingApprovalsCount={state.pendingApprovals.length}
                showWhenDisarmed
                className="size-1.5"
              />
              {statusMeta.label}
            </Badge>
          </div>
        </WorkspacePageHeader>

        <main className="min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="wide" className="gap-5">
            {/* Hero / Primary Control Bar */}
            <section className="rounded-xl border border-border bg-card p-5 shadow-xs">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex items-start gap-3.5">
                  <div
                    className={cn(
                      "flex size-11 shrink-0 items-center justify-center rounded-xl border transition-colors",
                      state.pendingApprovals.length > 0 || state.status === "awaiting_approval"
                        ? "border-warning/40 bg-warning-surface text-warning-foreground"
                        : isArmedOrActive
                          ? "border-success/40 bg-success/10 text-success-foreground"
                          : "border-border bg-muted/60 text-foreground",
                    )}
                  >
                    <HaloIcon className="size-6" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h1 className="text-lg font-semibold tracking-tight text-foreground">HALO</h1>
                      <Badge variant={statusMeta.variant} size="default">
                        <HaloStatusDot
                          status={state.status}
                          armed={state.armed}
                          pendingApprovalsCount={state.pendingApprovals.length}
                          showWhenDisarmed
                          className="size-1.5"
                        />
                        {statusMeta.label}
                      </Badge>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {isMacHost
                        ? "Provider-agnostic native macOS desktop vision, Accessibility-first control, deterministic fail-closed safety guard, and click-through Ink overlay."
                        : isWindowsHost
                          ? "Provider-agnostic native Windows desktop vision, UI Automation control, deterministic fail-closed safety guard, and click-through Ink overlay."
                          : "Provider-agnostic native desktop vision, Accessibility-first control, deterministic fail-closed safety guard, and click-through Ink overlay."}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    variant={state.armed ? "outline" : "default"}
                    size="default"
                    disabled={armDisabled}
                    onClick={handleToggleArmed}
                    data-testid="halo-arm-button"
                  >
                    {state.armed ? (
                      <>
                        <ShieldOffIcon />
                        {busyAction === "setArmed" ? "Disarming…" : "Disarm HALO"}
                      </>
                    ) : (
                      <>
                        <ShieldCheckIcon />
                        {busyAction === "setArmed" ? "Arming…" : "Arm HALO"}
                      </>
                    )}
                  </Button>

                  <Button
                    variant="destructive"
                    size="default"
                    disabled={!connected || busyAction === "kill"}
                    onClick={handleEmergencyStop}
                    data-testid="halo-emergency-stop-button"
                  >
                    <OctagonXIcon />
                    <span>{busyAction === "kill" ? "Stopping…" : "Emergency Stop"}</span>
                    <span className="ml-0.5 hidden font-mono text-2xs opacity-85 sm:inline">
                      (Esc × 2 / {killShortcutLabel})
                    </span>
                  </Button>
                </div>
              </div>

              {state.armed ? (
                <div
                  role="status"
                  className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-success/35 bg-success/10 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {voice.muted ? (
                      <MicOffIcon className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <MicIcon className="size-4 shrink-0 text-success-foreground" />
                    )}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
                        <span>
                          {voice.muted
                            ? "Hands-free voice muted"
                            : voice.detail ||
                              `Hands-free live — just speak to control ${isMacHost ? "your Mac" : "your computer"}`}
                        </span>
                        {voice.micLabel ? (
                          <Badge variant="outline" size="sm">
                            <span className="max-w-48 truncate">Mic: {voice.micLabel}</span>
                          </Badge>
                        ) : null}
                      </div>
                      {!voice.muted ? (
                        <div className="mt-1 flex items-center gap-2">
                          <div
                            className="h-1.5 w-24 overflow-hidden rounded-full bg-border/70"
                            aria-label="Microphone input level"
                          >
                            <div
                              className="h-full rounded-full bg-success transition-[width] duration-75"
                              style={{
                                width: `${Math.min(100, Math.max(4, Math.round(voice.level * 100)))}%`,
                              }}
                            />
                          </div>
                        </div>
                      ) : null}
                      {voice.transcript ? (
                        <div className="truncate text-muted-foreground">“{voice.transcript}”</div>
                      ) : (
                        <div className="text-muted-foreground">
                          Floating HALO HUD is active on your desktop. Just speak naturally — say
                          “Approve” / “Cancel” for confirmations, or “Stop HALO” /{" "}
                          {killShortcutLabel} to disarm.
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button size="xs" variant="outline" onClick={toggleHaloVoiceMute}>
                      {voice.muted ? <MicIcon /> : <MicOffIcon />}
                      {voice.muted ? "Unmute" : "Mute"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-4 flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  <MicIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>
                    {isMacHost
                      ? "Once macOS permissions are granted, clicking the HALO icon in the bottom bar toggles hands-free voice control directly (right-click it anytime for this settings screen)."
                      : isWindowsHost
                        ? "Once the Windows HALO helper is ready, clicking the HALO icon in the bottom bar toggles hands-free voice control directly (right-click it anytime for this settings screen)."
                        : "Clicking the HALO icon in the bottom bar toggles hands-free voice control directly once HALO is available on this host."}
                  </span>
                </div>
              )}

              {!connected ? (
                <div
                  role="status"
                  className="mt-4 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                >
                  <AlertTriangleIcon className="size-4 shrink-0 text-warning-foreground" />
                  <span>
                    Waiting for primary host connection. HALO controls will enable once the Workshop
                    server connects.
                  </span>
                </div>
              ) : !state.supported ? (
                <div
                  role="status"
                  className="mt-4 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                >
                  <AlertTriangleIcon className="size-4 shrink-0 text-warning-foreground" />
                  <span>
                    HALO native desktop control requires macOS or Windows (current platform:{" "}
                    <code className="font-mono text-foreground">{state.platform}</code>).
                  </span>
                </div>
              ) : null}

              {error || state.lastError ? (
                <div
                  role="alert"
                  className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive-foreground"
                >
                  <div className="flex items-start gap-2">
                    <XCircleIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                    <span>{error ?? state.lastError}</span>
                  </div>
                  {error ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Dismiss error"
                      onClick={halo.clearError}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* Pending Approvals Banner */}
            {state.pendingApprovals.length > 0 ? (
              <section
                role="alert"
                aria-label="Pending HALO approvals"
                data-testid="halo-pending-approvals"
                className="rounded-xl border border-warning/40 bg-warning-surface/75 p-4 shadow-xs"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldAlertIcon className="size-4 text-warning-foreground" />
                    <h2 className="text-sm font-semibold text-foreground">
                      Approval Required ({state.pendingApprovals.length})
                    </h2>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    Action paused by fail-closed GUI guard awaiting human review
                  </span>
                </div>

                <ul className="flex flex-col gap-3">
                  {state.pendingApprovals.map((approval) => (
                    <PendingApprovalItem
                      key={approval.id}
                      approval={approval}
                      nowMs={nowMs}
                      busy={busyAction === `resolveApproval:${approval.id}`}
                      onResolve={(decision, grantForConversation) =>
                        void halo.resolveApproval({
                          id: approval.id,
                          decision,
                          ...(grantForConversation !== undefined ? { grantForConversation } : {}),
                        })
                      }
                    />
                  ))}
                </ul>
              </section>
            ) : null}

            {/* Decision Model & Autonomy */}
            <section
              className="rounded-xl border border-border bg-card p-5 shadow-xs"
              data-testid="halo-autonomy-section"
            >
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SparklesIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold text-foreground">
                    Decision Model &amp; Autonomy
                  </h2>
                </div>
                <Badge
                  variant={state.settings.approvalMode === "hands_free" ? "success" : "outline"}
                  size="sm"
                >
                  {APPROVAL_MODE_BADGE_MAP[state.settings.approvalMode]}
                </Badge>
              </div>

              <div className="grid gap-5 lg:grid-cols-5">
                {/* Decision Model picker */}
                <div className="flex flex-col gap-2.5 lg:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      Decision Model (LLM)
                    </span>
                    {state.settings.modelSelection ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={controlsDisabled}
                        onClick={handleResetDecisionModel}
                        data-testid="halo-reset-model-button"
                      >
                        Use Auto
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Choose which provider and model plans HALO’s screen actions. Cloud models are
                    typically much faster than local LLMs.
                  </p>

                  {hasEnabledProvider && activeDecisionInstanceId !== null ? (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <ProviderModelPicker
                        environmentId={environmentId}
                        activeInstanceId={activeDecisionInstanceId}
                        model={activeDecisionModel}
                        lockedProvider={null}
                        instanceEntries={decisionInstanceEntries}
                        modelOptionsByInstance={decisionModelOptionsByInstance}
                        disabled={controlsDisabled}
                        triggerAriaLabel="HALO decision model"
                        {...(onOpenProviderSettings
                          ? { onOpenProviderSetup: onOpenProviderSettings }
                          : {})}
                        onInstanceModelChange={handleSelectDecisionModel}
                      />
                      <Badge
                        variant={
                          activeDecisionProvider && isLocalServerProvider(activeDecisionProvider)
                            ? "secondary"
                            : "info"
                        }
                        size="sm"
                      >
                        {state.settings.modelSelection ? "Pinned" : "Auto"}
                        {activeDecisionProvider
                          ? isLocalServerProvider(activeDecisionProvider)
                            ? " · Local"
                            : " · Cloud"
                          : ""}
                      </Badge>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                      {serverProviders.length > 0
                        ? "Enable a provider in Settings to choose HALO’s model."
                        : "Connect a computer and enable a provider in Settings to choose HALO’s model."}
                    </div>
                  )}
                </div>

                {/* Action Approval Mode selector */}
                <div className="flex flex-col gap-2 lg:col-span-3">
                  <span className="text-xs font-medium text-foreground">Action Approval Mode</span>
                  <div
                    className="flex flex-col gap-2"
                    role="radiogroup"
                    aria-label="HALO Action Approval Mode"
                  >
                    {APPROVAL_MODE_OPTIONS.map((option) => {
                      const selected = state.settings.approvalMode === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={controlsDisabled}
                          data-testid={`halo-approval-mode-${option.id}`}
                          onClick={() => handleSelectApprovalMode(option.id)}
                          className={cn(
                            "flex items-start justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors disabled:opacity-50",
                            selected
                              ? "border-primary/60 bg-primary/10 text-foreground"
                              : "border-border/70 bg-muted/20 text-foreground hover:bg-muted/40",
                          )}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium">{option.label}</div>
                            <div className="mt-0.5 text-2xs text-muted-foreground">
                              {option.detail}
                            </div>
                          </div>
                          <span
                            className={cn(
                              "mt-1 size-2 shrink-0 rounded-full",
                              selected ? "bg-primary" : "bg-border",
                            )}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* Permissions & Live Vision Grid */}
            <div className="grid gap-5 lg:grid-cols-2">
              {/* Platform Permissions & Helper Health */}
              <section className="flex flex-col rounded-xl border border-border bg-card p-5 shadow-xs">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <LockIcon className="size-4 text-muted-foreground" />
                    <h2 className="text-sm font-semibold text-foreground">
                      {isMacHost
                        ? "macOS Permissions & Helper Health"
                        : isWindowsHost
                          ? "Windows UI Automation & Helper Health"
                          : "Desktop Permissions & Helper Health"}
                    </h2>
                  </div>
                  {state.permissions.checkedAt ? (
                    <span className="text-2xs text-muted-foreground">
                      Checked {formatEventTime(state.permissions.checkedAt)}
                    </span>
                  ) : null}
                </div>

                <ul className="flex flex-1 flex-col divide-y divide-border/60">
                  {isMacHost ? (
                    <>
                      <PermissionRow
                        label="Accessibility"
                        detail="AX element trees, focus inspection, and synthetic clicks/keystrokes. On macOS 27+, also add Alstead Workshop under Privacy & Security → System & App Protection Override (+)."
                        granted={state.permissions.accessibility}
                        required
                        settingsTarget="accessibility"
                        canOpenSettings={canOpenDesktopSettings}
                        disabled={controlsDisabled}
                        onRequest={() => void halo.requestPermission("accessibility")}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                      <PermissionRow
                        label="Screen Recording"
                        detail="ScreenCaptureKit frame capture for desktop vision and stale-frame checks."
                        granted={state.permissions.screenRecording}
                        required
                        settingsTarget="screen-recording"
                        canOpenSettings={canOpenDesktopSettings}
                        disabled={controlsDisabled}
                        onRequest={() => void halo.requestPermission("screenRecording")}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                      <PermissionRow
                        label="Input Monitoring"
                        detail="Detects physical pointer/keyboard movement for instant user takeover."
                        granted={state.permissions.inputMonitoring}
                        required={false}
                        settingsTarget="input-monitoring"
                        canOpenSettings={canOpenDesktopSettings}
                        disabled={controlsDisabled}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                    </>
                  ) : isWindowsHost ? (
                    <>
                      <PermissionRow
                        label="UI Automation"
                        detail="Windows UI Automation element trees, focus inspection, and Win32 SendInput."
                        granted={state.permissions.accessibility}
                        required
                        canOpenSettings={false}
                        disabled={controlsDisabled}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                      <PermissionRow
                        label="Desktop Capture"
                        detail="Win32 GDI desktop frame capture for vision and stale-frame checks."
                        granted={state.permissions.screenRecording}
                        required
                        canOpenSettings={false}
                        disabled={controlsDisabled}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                      <PermissionRow
                        label="Input Detection"
                        detail="Detects physical pointer/keyboard activity via Win32 GetLastInputInfo for instant user takeover."
                        granted={state.permissions.inputMonitoring}
                        required={false}
                        canOpenSettings={false}
                        disabled={controlsDisabled}
                        onOpenSettings={halo.openPermissionSettings}
                      />
                    </>
                  ) : null}
                  <li className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <CpuIcon className="size-3.5 text-muted-foreground" />
                        <span className="text-sm font-medium text-foreground">
                          Native Helpers (focus / background)
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {state.helperAvailable
                          ? (state.helperPath ??
                            (isWindowsHost
                              ? "Bundled Windows native helper (alstead-halo-hands.exe) available"
                              : `Bundled ${hostOsLabel} native helper available`))
                          : isWindowsHost
                            ? "Windows HALO helper (alstead-halo-hands.exe) not found on this host"
                            : "Helper binary unavailable on this host"}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={state.focusHelperReady ? "success" : "secondary"} size="sm">
                        Focus: {state.focusHelperReady ? "Ready" : "Offline"}
                      </Badge>
                      <Badge
                        variant={state.backgroundHelperReady ? "success" : "secondary"}
                        size="sm"
                      >
                        Background: {state.backgroundHelperReady ? "Ready" : "Offline"}
                      </Badge>
                    </div>
                  </li>
                </ul>

                <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={controlsDisabled || !state.supported}
                    onClick={() => void halo.checkPermissions()}
                  >
                    <RefreshCwIcon
                      className={cn(busyAction === "checkPermissions" && "animate-spin")}
                    />
                    {isMacHost ? "Check Permissions" : "Check Health"}
                  </Button>
                  {isMacHost ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={controlsDisabled || !state.supported}
                      onClick={() => void halo.requestPermission("all")}
                    >
                      <ShieldCheckIcon />
                      Request Access
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={controlsDisabled || !state.supported}
                    onClick={() => void halo.restartHelpers()}
                  >
                    <CpuIcon />
                    {busyAction === "restartHelpers" ? "Restarting…" : "Restart Helpers"}
                  </Button>
                  {isMacHost ? (
                    <Button
                      size="sm"
                      variant="ghost-muted"
                      className="ml-auto"
                      disabled={!canOpenDesktopSettings}
                      title={
                        canOpenDesktopSettings
                          ? undefined
                          : "Opening macOS System Settings requires the desktop app"
                      }
                      onClick={() =>
                        void halo.openPermissionSettings(defaultPermissionSettingsTarget)
                      }
                    >
                      <ExternalLinkIcon />
                      System Settings
                    </Button>
                  ) : null}
                </div>
              </section>

              {/* Live Vision & Focus Panel */}
              <section className="flex flex-col rounded-xl border border-border bg-card p-5 shadow-xs">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <FocusIcon className="size-4 text-muted-foreground" />
                    <h2 className="text-sm font-semibold text-foreground">
                      Live Vision &amp; Focus Lease
                    </h2>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={
                        state.budget.breakerTripped
                          ? "error"
                          : state.budget.sessionActions >= state.budget.maxActionsPerSession
                            ? "warning"
                            : "outline"
                      }
                      size="default"
                      data-testid="halo-budget-badge"
                    >
                      {state.budget.breakerTripped
                        ? `Breaker tripped (${state.budget.sessionActions}/${state.budget.maxActionsPerSession})`
                        : `Budget ${state.budget.sessionActions}/${state.budget.maxActionsPerSession}`}
                    </Badge>
                    <Badge variant="outline" size="default">
                      {state.actionCount} {state.actionCount === 1 ? "action" : "actions"}
                    </Badge>
                  </div>
                </div>

                {/* Focus Lease readout */}
                <div className="mb-4 rounded-lg border border-border/70 bg-muted/35 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      Current Focus Lease
                    </span>
                    {state.lease ? (
                      <Badge variant="success" size="sm">
                        Active · {formatDurationSince(state.lease.since, nowMs)}
                      </Badge>
                    ) : (
                      <Badge variant="secondary" size="sm">
                        Idle
                      </Badge>
                    )}
                  </div>
                  {state.lease ? (
                    <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                      <div>
                        <span className="block text-2xs text-muted-foreground">Holder</span>
                        <span className="truncate font-mono font-medium text-foreground">
                          {state.lease.holder}
                        </span>
                      </div>
                      <div>
                        <span className="block text-2xs text-muted-foreground">Target App</span>
                        <span className="truncate font-medium text-foreground">
                          {state.lease.app ?? "Desktop"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-2xs text-muted-foreground">In-Flight</span>
                        <span className="font-mono font-medium text-foreground">
                          {state.lease.inFlight}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      No thread or agent currently holds the exclusive desktop focus lease.
                    </p>
                  )}
                </div>

                {/* Test Screenshot preview */}
                <div className="flex flex-1 flex-col justify-between gap-3">
                  <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/25">
                    {testFrame ? (
                      <figure className="flex flex-col">
                        <div className="relative flex max-h-52 items-center justify-center overflow-hidden bg-muted/60">
                          <img
                            src={testFrame.dataUrl}
                            alt={`HALO test capture from display ${testFrame.displayId}`}
                            className="max-h-52 w-full object-contain"
                          />
                        </div>
                        <figcaption className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-card px-3 py-2 text-2xs text-muted-foreground">
                          <span className="font-mono text-foreground">
                            {testFrame.width} × {testFrame.height} px · {testFrame.scale}× scale
                          </span>
                          <span className="font-mono">
                            Display {testFrame.displayId} · {Math.round(testFrame.ms)} ms
                          </span>
                        </figcaption>
                      </figure>
                    ) : (
                      <div className="flex min-h-36 flex-col items-center justify-center gap-1.5 px-4 py-6 text-center">
                        <CameraIcon className="size-5 text-muted-foreground/70" />
                        <p className="text-xs font-medium text-foreground">
                          No test frame captured yet
                        </p>
                        <p className="max-w-xs text-xs text-muted-foreground">
                          {isMacHost
                            ? "Capture a quick ScreenCaptureKit test frame to verify display access, resolution scaling, and latency."
                            : "Capture a quick native desktop test frame to verify display access, DPI scaling, and latency."}
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={controlsDisabled || !state.supported}
                      onClick={() => void handleTestScreenshot()}
                    >
                      <CameraIcon />
                      {busyAction === "testScreenshot" ? "Capturing…" : "Capture Test Frame"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={controlsDisabled}
                      onClick={() => void halo.clearAnnotations()}
                    >
                      <EraserIcon />
                      Clear Overlay
                    </Button>
                  </div>
                </div>
              </section>
            </div>

            {/* Visual Grounder (Dual-Model) */}
            <HaloGrounderCard
              settings={state.settings}
              status={state.grounder}
              inferenceServers={inferenceServers}
              disabled={controlsDisabled}
              onUpdateSettings={halo.updateSettings}
              onTestLocate={onTestLocate ?? halo.testLocate}
            />

            {/* Voice Output & Listening Model */}
            <section
              className="rounded-xl border border-border bg-card p-5 shadow-xs"
              data-testid="halo-voice-settings-section"
            >
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {state.settings.voiceEngine === "off" ? (
                    <VolumeXIcon className="size-4 text-muted-foreground" />
                  ) : (
                    <Volume2Icon className="size-4 text-muted-foreground" />
                  )}
                  <h2 className="text-sm font-semibold text-foreground">
                    Voice Output &amp; Listening Model
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {voiceRuntimeStatus?.available ? (
                    <Badge variant="success" size="sm">
                      Kokoro 82M · Bundled
                    </Badge>
                  ) : state.settings.voiceEngine === "kokoro" ? (
                    <Badge variant="secondary" size="sm">
                      System Fallback
                    </Badge>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={state.settings.voiceEngine === "off"}
                    onClick={handlePreviewVoice}
                    data-testid="halo-test-voice-button"
                  >
                    {previewingVoice ? <SquareIcon /> : <PlayIcon />}
                    {previewingVoice ? "Stop Preview" : "Test Voice"}
                  </Button>
                </div>
              </div>

              <div className="grid gap-5 lg:grid-cols-5">
                {/* Left column: Voice engine + speed + STT model */}
                <div className="flex flex-col gap-4 lg:col-span-2">
                  <div>
                    <div className="mb-2 text-xs font-medium text-foreground">Voice Engine</div>
                    <div
                      className="flex flex-col gap-1.5"
                      role="radiogroup"
                      aria-label="Voice Engine"
                    >
                      {voiceEngineOptions.map((option) => {
                        const selected = state.settings.voiceEngine === option.id;
                        return (
                          <button
                            key={option.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={controlsDisabled}
                            onClick={() => handleSelectVoiceEngine(option.id)}
                            className={cn(
                              "flex items-center justify-between rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-50",
                              selected
                                ? "border-primary/60 bg-primary/10 text-foreground"
                                : "border-border/70 bg-muted/20 text-foreground hover:bg-muted/40",
                            )}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-medium">{option.label}</div>
                              <div className="text-2xs text-muted-foreground">{option.detail}</div>
                            </div>
                            <span
                              className={cn(
                                "size-2 shrink-0 rounded-full",
                                selected ? "bg-primary" : "bg-border",
                              )}
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">Speaking Speed</span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        {state.settings.voiceSpeed.toFixed(2).replace(/0$/, "")}×
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {VOICE_SPEED_PRESETS.map((speed) => {
                        const selected = Math.abs(state.settings.voiceSpeed - speed) < 0.01;
                        return (
                          <Button
                            key={speed}
                            size="xs"
                            variant={selected ? "default" : "outline"}
                            disabled={controlsDisabled || state.settings.voiceEngine === "off"}
                            onClick={() => handleSelectVoiceSpeed(speed)}
                          >
                            {speed}×
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground">
                        Listening Model (STT)
                      </div>
                      <div className="truncate text-2xs text-muted-foreground">
                        {listeningModel
                          ? `${listeningModel.name} · ${listeningModel.installed ? "Ready" : "Auto-downloads on first arm"}`
                          : "Local speech recognition (auto-downloads on first arm)"}
                      </div>
                    </div>
                    {onOpenVoiceSettings ? (
                      <Button size="xs" variant="outline" onClick={onOpenVoiceSettings}>
                        Change Model
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Right column: Bundled Kokoro studio voice presets */}
                <div className="flex flex-col lg:col-span-3">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">
                      Bundled Neural Voices
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      100% offline · 24 kHz studio synthesis
                    </span>
                  </div>
                  <div
                    className="grid gap-2 sm:grid-cols-2"
                    role="radiogroup"
                    aria-label="HALO Voice Preset"
                  >
                    {HALO_VOICE_PRESETS.map((preset) => {
                      const selected = state.settings.voiceId === preset.id;
                      const voiceDisabled =
                        controlsDisabled || state.settings.voiceEngine !== "kokoro";
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={voiceDisabled}
                          onClick={() => handleSelectVoicePreset(preset.id)}
                          className={cn(
                            "flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-45",
                            selected && state.settings.voiceEngine === "kokoro"
                              ? "border-primary/60 bg-primary/10 text-foreground"
                              : "border-border/70 bg-muted/20 text-foreground hover:bg-muted/40",
                          )}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-medium">{preset.name}</span>
                              <Badge variant="outline" size="sm">
                                {preset.accent}
                              </Badge>
                            </div>
                            <div className="truncate text-2xs text-muted-foreground">
                              {preset.gender} · {preset.style}
                            </div>
                          </div>
                          <span
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              selected && state.settings.voiceEngine === "kokoro"
                                ? "bg-primary"
                                : "bg-border",
                            )}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* Active Grants + Policy Settings Grid */}
            <div className="grid gap-5 lg:grid-cols-5">
              {/* Active Conversation Grants */}
              <section className="flex flex-col rounded-xl border border-border bg-card p-5 shadow-xs lg:col-span-2">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <SparklesIcon className="size-4 text-muted-foreground" />
                    <h2 className="text-sm font-semibold text-foreground">Active Grants</h2>
                  </div>
                  {state.activeGrants.length > 0 ? (
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={controlsDisabled}
                      onClick={() => void halo.revokeGrant("all")}
                    >
                      Revoke All
                    </Button>
                  ) : null}
                </div>
                <p className="mb-3 text-xs text-muted-foreground">
                  Temporary conversation-scoped approvals for non-destructive clicks or typing in a
                  specific app.
                </p>

                {state.activeGrants.length === 0 ? (
                  <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border/80 px-4 py-8 text-center text-xs text-muted-foreground">
                    No active conversation grants. Every guarded action will prompt for approval.
                  </div>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {state.activeGrants.map((grant: HaloGrant) => (
                      <li
                        key={grant.key}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {grant.app}
                            </span>
                            <Badge variant="info" size="sm">
                              {grant.actionClass}
                            </Badge>
                          </div>
                          <span className="text-2xs text-muted-foreground">
                            Expires in {formatCountdown(grant.expiresAt, nowMs)}
                          </span>
                        </div>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busyAction === `revokeGrant:${grant.key}`}
                          onClick={() => void halo.revokeGrant(grant.key)}
                        >
                          Revoke
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Policy & Execution Settings */}
              <section className="flex flex-col rounded-xl border border-border bg-card p-5 shadow-xs lg:col-span-3">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    Policy &amp; Execution Settings
                  </h2>
                  <Badge
                    variant={state.settings.approvalMode === "hands_free" ? "success" : "outline"}
                    size="sm"
                  >
                    {APPROVAL_MODE_BADGE_MAP[state.settings.approvalMode]}
                  </Badge>
                </div>

                <div className="flex flex-col divide-y divide-border/60">
                  {executionSettings.map((setting) => {
                    const checked = state.settings[setting.key];
                    const switchId = `halo-setting-${setting.key}`;
                    const descId = `${switchId}-desc`;
                    return (
                      <div
                        key={setting.key}
                        className="flex items-start justify-between gap-4 py-3 first:pt-1"
                      >
                        <div className="min-w-0">
                          <label
                            htmlFor={switchId}
                            className="block cursor-pointer text-sm font-medium text-foreground"
                          >
                            {setting.label}
                          </label>
                          <p id={descId} className="mt-0.5 text-xs text-muted-foreground">
                            {setting.description}
                          </p>
                        </div>
                        <Switch
                          id={switchId}
                          checked={checked}
                          disabled={controlsDisabled}
                          aria-describedby={descId}
                          onCheckedChange={(next) => handleToggleSetting(setting.key, next)}
                        />
                      </div>
                    );
                  })}
                </div>

                {/* Out-of-Model Action Budget & Runaway Circuit Breaker */}
                <div className="mt-4 grid gap-3 border-t border-border/60 pt-4 sm:grid-cols-2">
                  <div>
                    <div className="text-sm font-medium text-foreground">Session Action Budget</div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Auto-disarms HALO after this many acting tool calls in one armed session.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {ACTION_BUDGET_PRESETS.map((cap) => (
                        <Button
                          key={cap}
                          type="button"
                          size="xs"
                          variant={
                            state.settings.maxActionsPerSession === cap ? "default" : "outline"
                          }
                          disabled={controlsDisabled}
                          onClick={() => void halo.updateSettings({ maxActionsPerSession: cap })}
                        >
                          {cap} actions
                        </Button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-sm font-medium text-foreground">
                      Runaway Circuit Breaker
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Auto-disarms after this many consecutive acting errors without a success.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {CIRCUIT_BREAKER_PRESETS.map((limit) => (
                        <Button
                          key={limit}
                          type="button"
                          size="xs"
                          variant={
                            state.settings.maxConsecutiveErrors === limit ? "default" : "outline"
                          }
                          disabled={controlsDisabled}
                          onClick={() => void halo.updateSettings({ maxConsecutiveErrors: limit })}
                        >
                          {limit} errors
                        </Button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Custom Hands-Off Apps editor */}
                <div className="mt-4 border-t border-border/60 pt-4">
                  <label
                    htmlFor={handsOffInputId}
                    className="block text-sm font-medium text-foreground"
                  >
                    Custom Hands-Off Apps
                  </label>
                  <p id={handsOffHintId} className="mt-0.5 text-xs text-muted-foreground">
                    Apps listed here always require explicit human confirmation before HALO can
                    interact with them.
                  </p>

                  <form onSubmit={handleAddHandsOffApp} className="mt-2.5 flex items-center gap-2">
                    <Input
                      id={handsOffInputId}
                      value={handsOffDraft}
                      onChange={(event) => setHandsOffDraft(event.target.value)}
                      placeholder="e.g. 1Password, Terminal, Banking"
                      aria-describedby={handsOffHintId}
                      disabled={controlsDisabled}
                      size="sm"
                      className="flex-1"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={controlsDisabled || handsOffDraft.trim().length === 0}
                    >
                      <PlusIcon />
                      Add App
                    </Button>
                  </form>

                  {state.settings.customHandsOffApps.length > 0 ? (
                    <ul
                      className="mt-2.5 flex flex-wrap gap-1.5"
                      aria-label="Custom hands-off apps"
                    >
                      {state.settings.customHandsOffApps.map((appName) => (
                        <li key={appName}>
                          <span className="inline-flex h-7 items-center gap-1.5 rounded-md bg-secondary pr-1 pl-2 text-xs font-medium text-secondary-foreground sm:h-6">
                            <span>{appName}</span>
                            <button
                              type="button"
                              aria-label={`Remove ${appName}`}
                              disabled={controlsDisabled}
                              onClick={() => handleRemoveHandsOffApp(appName)}
                              className="inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                            >
                              <XIcon className="size-3" aria-hidden="true" />
                            </button>
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">
                      No custom hands-off apps configured (built-in security defaults still apply).
                    </p>
                  )}
                </div>
              </section>
            </div>

            {/* Saved Voice Workflows */}
            <section
              className="rounded-xl border border-border bg-card p-5 shadow-xs"
              data-testid="halo-workflows-section"
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ZapIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold text-foreground">Saved Voice Workflows</h2>
                </div>
                <Badge variant="outline" size="sm">
                  {state.workflows.length} saved
                </Badge>
              </div>
              <p className="mb-4 text-xs text-muted-foreground">
                Save multi-step desktop instructions to replay by voice (“Run workflow &lt;name&gt;”
                or “Save this workflow as &lt;name&gt;”) or in one click below. Every workflow still
                runs through the full fail-closed HALO approval guard.
              </p>

              <form
                onSubmit={handleSaveWorkflow}
                className="mb-4 grid gap-2 sm:grid-cols-12 sm:items-center"
              >
                <Input
                  id={workflowNameInputId}
                  value={workflowNameDraft}
                  onChange={(event) => setWorkflowNameDraft(event.target.value)}
                  placeholder="Workflow name (e.g. Morning Triage)"
                  aria-label="Workflow name"
                  disabled={controlsDisabled}
                  size="sm"
                  className="sm:col-span-4"
                />
                <Input
                  id={workflowPromptInputId}
                  value={workflowPromptDraft}
                  onChange={(event) => setWorkflowPromptDraft(event.target.value)}
                  placeholder="Instruction (e.g. Open Mail and summarize unread messages)"
                  aria-label="Workflow instruction"
                  disabled={controlsDisabled}
                  size="sm"
                  className="sm:col-span-6"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={
                    controlsDisabled ||
                    workflowNameDraft.trim().length === 0 ||
                    workflowPromptDraft.trim().length === 0
                  }
                  className="sm:col-span-2"
                >
                  <PlusIcon />
                  Save Workflow
                </Button>
              </form>

              {state.workflows.length === 0 ? (
                <div className="flex items-center justify-center rounded-lg border border-dashed border-border/80 px-4 py-6 text-center text-xs text-muted-foreground">
                  No saved workflows yet. Add one above or say “Save this workflow as Morning
                  Triage” after giving HALO a voice command.
                </div>
              ) : (
                <ul className="flex flex-col gap-2" aria-label="Saved HALO workflows">
                  {state.workflows.map((workflow) => (
                    <li
                      key={workflow.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {workflow.name}
                          </span>
                          <Badge variant="secondary" size="sm">
                            {workflow.runCount} {workflow.runCount === 1 ? "run" : "runs"}
                          </Badge>
                        </div>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {workflow.prompt}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={controlsDisabled || !state.armed}
                          title={
                            state.armed
                              ? `Run "${workflow.name}" now`
                              : "Arm HALO first to run workflows"
                          }
                          onClick={() => handleRunWorkflow(workflow)}
                        >
                          <PlayIcon />
                          Run
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Delete workflow ${workflow.name}`}
                          disabled={busyAction === `deleteWorkflow:${workflow.id}`}
                          onClick={() => void halo.deleteWorkflow({ id: workflow.id })}
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Zero-PII Event Timeline */}
            <section className="rounded-xl border border-border bg-card p-5 shadow-xs">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">Zero-PII Event Timeline</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Zero PII is ever logged — telemetry records allowlisted event codes, verdicts,
                    and timings only (never typed text, window titles, control labels, or
                    screenshots).
                  </p>
                </div>
                <Badge variant="outline" size="default">
                  {orderedEvents.length} {orderedEvents.length === 1 ? "event" : "events"}
                </Badge>
              </div>

              {orderedEvents.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border/80 px-4 py-8 text-center text-xs text-muted-foreground">
                  No HALO events recorded in this session yet.
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto rounded-lg border border-border/60">
                  <Table>
                    <caption className="sr-only">Zero-PII HALO diagnostic event timeline</caption>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">Time</TableHead>
                        <TableHead scope="col">Event</TableHead>
                        <TableHead scope="col">Kind</TableHead>
                        <TableHead scope="col">Verdict</TableHead>
                        <TableHead scope="col">Reason</TableHead>
                        <TableHead scope="col">
                          <span className="block text-right">Latency</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {orderedEvents.map((entry: HaloEventLogEntry) => (
                        <TableRow key={entry.id}>
                          <TableCell>
                            <span className="font-mono text-muted-foreground">
                              {formatEventTime(entry.ts)}
                            </span>
                          </TableCell>
                          <TableCell>
                            <span className="font-mono font-medium text-foreground">
                              {entry.event}
                            </span>
                          </TableCell>
                          <TableCell>
                            <span className="font-mono text-muted-foreground">
                              {entry.kind ?? "—"}
                            </span>
                          </TableCell>
                          <TableCell>
                            {entry.verdict ? (
                              <Badge variant={verdictBadgeVariant(entry.verdict)} size="sm">
                                {entry.verdict}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <span className="font-mono text-muted-foreground">
                              {entry.reason ?? "—"}
                            </span>
                          </TableCell>
                          <TableCell>
                            <span className="block text-right font-mono text-muted-foreground">
                              {entry.ms !== undefined ? `${Math.round(entry.ms)} ms` : "—"}
                            </span>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </section>
          </WorkspacePageContainer>
        </main>
      </div>
    </SidebarInset>
  );
}

function PendingApprovalItem({
  approval,
  nowMs,
  busy,
  onResolve,
}: {
  readonly approval: HaloPendingApproval;
  readonly nowMs: number;
  readonly busy: boolean;
  readonly onResolve: (decision: "allow" | "deny", grantForConversation?: boolean) => void;
}) {
  return (
    <li className="rounded-lg border border-warning/30 bg-card p-3.5 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {approval.app ? (
              <Badge variant="outline" size="sm">
                {approval.app}
              </Badge>
            ) : null}
            <Badge variant="warning" size="sm">
              {approval.guardCode}
            </Badge>
            <span className="font-mono text-xs text-muted-foreground">
              {approval.toolName} · {approval.actionKind}
            </span>
            <span className="ml-auto text-xs font-medium text-warning-foreground sm:ml-1">
              Expires in {formatCountdown(approval.expiresAt, nowMs)}
            </span>
          </div>

          <p className="text-sm font-medium text-foreground">{approval.summary}</p>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {approval.targetRole || approval.targetLabel ? (
              <span>
                Target:{" "}
                <span className="font-medium text-foreground">
                  {[approval.targetRole, approval.targetLabel].filter(Boolean).join(" — ")}
                </span>
              </span>
            ) : null}
            {approval.targetPoint ? (
              <span className="font-mono">
                ({Math.round(approval.targetPoint.x)}, {Math.round(approval.targetPoint.y)})
              </span>
            ) : null}
            <span>Reason: {approval.reason}</span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="default"
            disabled={busy}
            onClick={() => onResolve("allow", false)}
          >
            Allow Once
          </Button>
          {approval.grantable ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onResolve("allow", true)}
            >
              Allow in {approval.grantable.app}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy}
            onClick={() => onResolve("deny")}
          >
            Deny
          </Button>
        </div>
      </div>
    </li>
  );
}

function PermissionRow({
  label,
  detail,
  granted,
  required,
  settingsTarget,
  canOpenSettings,
  disabled,
  onRequest,
  onOpenSettings,
}: {
  readonly label: string;
  readonly detail: string;
  readonly granted: boolean;
  readonly required: boolean;
  readonly settingsTarget?: HaloPermissionSettingsTarget;
  readonly canOpenSettings: boolean;
  readonly disabled: boolean;
  readonly onRequest?: () => void;
  readonly onOpenSettings: (target: HaloPermissionSettingsTarget) => Promise<void>;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {granted ? (
            <CheckCircle2Icon
              className="size-4 shrink-0 text-success-foreground"
              aria-hidden="true"
            />
          ) : (
            <AlertTriangleIcon
              className={cn(
                "size-4 shrink-0",
                required ? "text-warning-foreground" : "text-muted-foreground",
              )}
              aria-hidden="true"
            />
          )}
          <span className="text-sm font-medium text-foreground">{label}</span>
          <Badge variant={granted ? "success" : required ? "warning" : "secondary"} size="sm">
            {granted ? "Granted" : required ? "Required" : "Optional"}
          </Badge>
        </div>
        <p className="mt-0.5 pl-6 text-xs text-muted-foreground">{detail}</p>
      </div>

      {!granted && (onRequest || settingsTarget) ? (
        <div className="flex items-center gap-1.5 pl-6 sm:pl-0">
          {onRequest ? (
            <Button size="xs" variant="outline" disabled={disabled} onClick={onRequest}>
              Request
            </Button>
          ) : null}
          {settingsTarget ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={!canOpenSettings}
              title={
                canOpenSettings
                  ? undefined
                  : "Opening macOS System Settings requires the desktop app"
              }
              onClick={() => void onOpenSettings(settingsTarget)}
            >
              <ExternalLinkIcon />
              Settings
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
