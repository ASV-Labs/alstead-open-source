/**
 * HALO (High Altitude Low Opening) — Provider-agnostic desktop control contracts.
 *
 * Combines a native macOS AX-first / ScreenCaptureKit / HandsWin architecture
 * with a deterministic fail-closed GUI guard, pixel stale-frame verification,
 * zero-PII allowlisted telemetry, and a non-focus-stealing Ink overlay.
 *
 * @module Halo
 */
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const HALO_WS_METHODS = {
  haloGetState: "halo.getState",
  haloSetArmed: "halo.setArmed",
  haloKill: "halo.kill",
  haloUpdateSettings: "halo.updateSettings",
  haloCheckPermissions: "halo.checkPermissions",
  haloRequestPermission: "halo.requestPermission",
  haloRestartHelpers: "halo.restartHelpers",
  haloResolveApproval: "halo.resolveApproval",
  haloRevokeGrant: "halo.revokeGrant",
  haloClearAnnotations: "halo.clearAnnotations",
  haloTestScreenshot: "halo.testScreenshot",
  haloTestLocate: "halo.testLocate",
  haloLiveContext: "halo.liveContext",
  haloRunLocalProcedure: "halo.runLocalProcedure",
  haloSaveWorkflow: "halo.saveWorkflow",
  haloDeleteWorkflow: "halo.deleteWorkflow",
  haloSubscribeState: "halo.subscribeState",
  haloSubscribeOverlay: "halo.subscribeOverlay",
} as const;

export const HaloStatus = Schema.Literals([
  "disarmed",
  "armed",
  "acting",
  "awaiting_approval",
  "user_takeover",
  "error",
]);
export type HaloStatus = typeof HaloStatus.Type;

export const HaloPermissions = Schema.Struct({
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  inputMonitoring: Schema.Boolean,
  fullDiskAccess: Schema.Boolean,
  checkedAt: Schema.NullOr(IsoDateTime),
});
export type HaloPermissions = typeof HaloPermissions.Type;

export const HaloVoiceEngine = Schema.Literals(["kokoro", "system", "off"]);
export type HaloVoiceEngine = typeof HaloVoiceEngine.Type;

export const HaloGrounderMode = Schema.Literals([
  "auto",
  "hybrid",
  "visual_only",
  "ax_only",
  "off",
]);
export type HaloGrounderMode = typeof HaloGrounderMode.Type;

export const HaloGrounderProfile = Schema.Literals(["auto", "ui-tars", "qwen-vl", "generic"]);
export type HaloGrounderProfile = typeof HaloGrounderProfile.Type;

export const HaloGrounderStrategy = Schema.Literals([
  "ax",
  "browser_dom",
  "visual_grounder",
  "visual_refined",
]);
export type HaloGrounderStrategy = typeof HaloGrounderStrategy.Type;

export const HaloCoordSpace = Schema.Literals(["pixels", "points", "norm1000"]);
export type HaloCoordSpace = typeof HaloCoordSpace.Type;

export const HaloVoicePresetId = Schema.Literals([
  "af_heart",
  "af_bella",
  "af_nova",
  "af_sky",
  "am_michael",
  "am_fenrir",
  "bf_emma",
  "bm_george",
]);
export type HaloVoicePresetId = typeof HaloVoicePresetId.Type;

export interface HaloVoicePresetInfo {
  readonly id: HaloVoicePresetId;
  readonly name: string;
  readonly accent: "US" | "UK";
  readonly gender: "Female" | "Male";
  readonly style: string;
}

export const HALO_VOICE_PRESETS: readonly HaloVoicePresetInfo[] = [
  { id: "af_heart", name: "Heart", accent: "US", gender: "Female", style: "Warm & natural" },
  { id: "af_bella", name: "Bella", accent: "US", gender: "Female", style: "Crisp & expressive" },
  { id: "af_nova", name: "Nova", accent: "US", gender: "Female", style: "Clear assistant" },
  { id: "af_sky", name: "Sky", accent: "US", gender: "Female", style: "Bright & calm" },
  { id: "am_michael", name: "Michael", accent: "US", gender: "Male", style: "Conversational" },
  { id: "am_fenrir", name: "Fenrir", accent: "US", gender: "Male", style: "Deep & steady" },
  { id: "bf_emma", name: "Emma", accent: "UK", gender: "Female", style: "Refined British" },
  { id: "bm_george", name: "George", accent: "UK", gender: "Male", style: "Classic British" },
] as const;

export const HaloApprovalMode = Schema.Literals(["hands_free", "balanced", "strict"]);
export type HaloApprovalMode = typeof HaloApprovalMode.Type;

export const HaloSettings = Schema.Struct({
  /** Append a 150ms post-action `now:` AX observation line to acting tool results. */
  observeAfterAction: Schema.Boolean,
  /** Overlay a pixel ruler border on screenshots for models with weaker coordinate grounding. */
  coordinateRuler: Schema.Boolean,
  /** Draw numbered Set-of-Mark [1..N] bounding-box tags onto screenshots with a compact control legend. */
  setOfMark: Schema.Boolean,
  /** Cap default halo_screenshot captures to 1280px max edge (unless fullRes: true) to speed up local VLM vision prefill. */
  compactScreenshots: Schema.Boolean,
  /** Filter halo_ax_tree down to deduplicated interactive controls to save context tokens. */
  interactiveAxOnly: Schema.Boolean,
  /** Enable compiled NSAppleScript fast-path tools for Safari and Chrome-family browsers. */
  browserFastPath: Schema.Boolean,
  /** Render the click-through Ink presence, teaching shapes, and non-focus-stealing approval HUD. */
  overlayEnabled: Schema.Boolean,
  /** Expose core HALO tools when a session uses the lean MCP tool profile. */
  includeInLeanProfile: Schema.Boolean,
  /** Additional app names treated as hands-off (always require explicit confirmation). */
  customHandsOffApps: Schema.Array(TrimmedNonEmptyString),
  /** Spoken reply engine for hands-free HALO ("kokoro" bundled neural, "system" macOS, or "off"). */
  voiceEngine: HaloVoiceEngine,
  /** Selected bundled Kokoro voice preset. */
  voiceId: HaloVoicePresetId,
  /** Spoken reply speed multiplier (0.8 to 1.3). */
  voiceSpeed: Schema.Finite,
  /** Block reading or acting on Incognito / Private Browsing / Tor windows. */
  incognitoShield: Schema.Boolean,
  /** Redact API keys, tokens, passwords, OTPs, and card numbers before sending screen text to an LLM. */
  secretRedaction: Schema.Boolean,
  /** Detect indirect prompt-injection attempts on screen and escalate tainted windows to explicit approval. */
  promptInjectionGuard: Schema.Boolean,
  /** Allow speaking over HALO mid-sentence to immediately interrupt playback and issue a new command. */
  bargeInEnabled: Schema.Boolean,
  /** Action approval mode ("hands_free" auto-approves, "balanced" prompts on risky effects, "strict" fail-closed). */
  approvalMode: HaloApprovalMode,
  /** Optional explicit provider/model override for HALO voice decision turns; null uses auto-selection. */
  modelSelection: Schema.NullOr(ModelSelection),
  /** Speak short non-blocking Kokoro micro-feedback cues when voice actions begin executing. */
  spokenMicroFeedback: Schema.Boolean,
  /** Bind acting tools to the latest observed window/URL/display state and reject drifted actions before firing. */
  observationBoundActions: Schema.Boolean,
  /** Hard out-of-model cap on acting tool calls per armed session (5 to 500). */
  maxActionsPerSession: NonNegativeInt,
  /** Consecutive acting failures before the runaway circuit breaker disarms HALO (2 to 20). */
  maxConsecutiveErrors: NonNegativeInt,
  /** Dual-model grounder strategy ("hybrid" = AX/DOM fast-path then visual grounder). */
  grounderMode: HaloGrounderMode,
  /** Registered InferenceServerId hosting the visual grounder (null = auto-select ready server). */
  grounderServerId: Schema.NullOr(TrimmedNonEmptyString),
  /** Model ID on the grounder server (null = auto-select best installed grounding/vision model). */
  grounderModel: Schema.NullOr(TrimmedNonEmptyString),
  /** Prompt & coordinate parser profile for the visual grounder model family. */
  grounderProfile: HaloGrounderProfile,
  /** Max long-edge pixels for screenshots sent to the visual grounder (640 to 2560). */
  grounderMaxImageEdge: NonNegativeInt,
  /** Run a tight native-resolution Retina crop pass when visual grounding confidence is borderline. */
  grounderRefineCrop: Schema.Boolean,
});
export type HaloSettings = typeof HaloSettings.Type;

export const DEFAULT_HALO_SETTINGS: HaloSettings = {
  observeAfterAction: true,
  coordinateRuler: false,
  setOfMark: true,
  compactScreenshots: true,
  interactiveAxOnly: true,
  browserFastPath: true,
  overlayEnabled: true,
  includeInLeanProfile: true,
  customHandsOffApps: [],
  voiceEngine: "kokoro",
  voiceId: "af_heart",
  voiceSpeed: 1.05,
  incognitoShield: true,
  secretRedaction: true,
  promptInjectionGuard: true,
  bargeInEnabled: true,
  approvalMode: "hands_free",
  modelSelection: null,
  spokenMicroFeedback: false,
  observationBoundActions: true,
  maxActionsPerSession: 80,
  maxConsecutiveErrors: 8,
  grounderMode: "hybrid",
  grounderServerId: null,
  grounderModel: null,
  grounderProfile: "auto",
  grounderMaxImageEdge: 1280,
  grounderRefineCrop: true,
};

export const HaloPoint = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});
export type HaloPoint = typeof HaloPoint.Type;

export const HaloRect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
});
export type HaloRect = typeof HaloRect.Type;

export const HaloGrantable = Schema.Struct({
  app: TrimmedNonEmptyString,
  actionClass: Schema.Literals(["click", "type"]),
});
export type HaloGrantable = typeof HaloGrantable.Type;

export const HaloPendingApproval = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: Schema.NullOr(Schema.String),
  toolName: TrimmedNonEmptyString,
  actionKind: TrimmedNonEmptyString,
  summary: Schema.String,
  reason: Schema.String,
  guardCode: Schema.String,
  app: Schema.NullOr(Schema.String),
  targetLabel: Schema.NullOr(Schema.String),
  targetRole: Schema.NullOr(Schema.String),
  targetPoint: Schema.NullOr(HaloPoint),
  grantable: Schema.NullOr(HaloGrantable),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
export type HaloPendingApproval = typeof HaloPendingApproval.Type;

export const HaloGrant = Schema.Struct({
  key: TrimmedNonEmptyString,
  app: TrimmedNonEmptyString,
  actionClass: Schema.Literals(["click", "type"]),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
});
export type HaloGrant = typeof HaloGrant.Type;

export const HaloLeaseInfo = Schema.Struct({
  holder: TrimmedNonEmptyString,
  app: Schema.NullOr(Schema.String),
  since: Schema.Number,
  inFlight: NonNegativeInt,
});
export type HaloLeaseInfo = typeof HaloLeaseInfo.Type;

/**
 * Strictly zero-PII diagnostic log entry (modeled on desktop-control's EventLog).
 * Never carries typed text, window titles, control names, screenshots, or file contents.
 */
export const HaloEventLogEntry = Schema.Struct({
  id: NonNegativeInt,
  ts: IsoDateTime,
  event: Schema.String,
  kind: Schema.optional(Schema.String),
  verdict: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  ms: Schema.optional(Schema.Number),
});
export type HaloEventLogEntry = typeof HaloEventLogEntry.Type;

export const HaloWorkflow = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  runCount: NonNegativeInt,
  createdAt: IsoDateTime,
  lastRunAt: Schema.NullOr(IsoDateTime),
});
export type HaloWorkflow = typeof HaloWorkflow.Type;

export const HaloBudgetState = Schema.Struct({
  sessionActions: NonNegativeInt,
  maxActionsPerSession: NonNegativeInt,
  consecutiveErrors: NonNegativeInt,
  maxConsecutiveErrors: NonNegativeInt,
  breakerTripped: Schema.Boolean,
});
export type HaloBudgetState = typeof HaloBudgetState.Type;

export const HaloGrounderStatus = Schema.Struct({
  mode: HaloGrounderMode,
  available: Schema.Boolean,
  resolvedServerId: Schema.NullOr(Schema.String),
  resolvedServerName: Schema.NullOr(Schema.String),
  resolvedModel: Schema.NullOr(Schema.String),
  resolvedProfile: HaloGrounderProfile,
  memoryWarning: Schema.NullOr(Schema.String),
  lastStrategy: Schema.NullOr(HaloGrounderStrategy),
  lastLatencyMs: Schema.NullOr(Schema.Number),
  lastError: Schema.NullOr(Schema.String),
});
export type HaloGrounderStatus = typeof HaloGrounderStatus.Type;

export const HaloStateSnapshot = Schema.Struct({
  supported: Schema.Boolean,
  platform: Schema.String,
  helperAvailable: Schema.Boolean,
  helperPath: Schema.NullOr(Schema.String),
  focusHelperReady: Schema.Boolean,
  backgroundHelperReady: Schema.Boolean,
  armed: Schema.Boolean,
  status: HaloStatus,
  lastError: Schema.NullOr(Schema.String),
  permissions: HaloPermissions,
  settings: HaloSettings,
  lease: Schema.NullOr(HaloLeaseInfo),
  pendingApprovals: Schema.Array(HaloPendingApproval),
  activeGrants: Schema.Array(HaloGrant),
  recentEvents: Schema.Array(HaloEventLogEntry),
  workflows: Schema.Array(HaloWorkflow),
  budget: HaloBudgetState,
  grounder: Schema.optional(HaloGrounderStatus),
  actionCount: NonNegativeInt,
});
export type HaloStateSnapshot = typeof HaloStateSnapshot.Type;

// ── Overlay Events (Server → Electron Click-Through Overlay) ──────────────

export const HaloInkState = Schema.Literals([
  "idle",
  "pointing",
  "clicking",
  "typing",
  "thinking",
  "paused",
  "review",
]);
export type HaloInkState = typeof HaloInkState.Type;

export const HaloOverlayShape = Schema.Union([
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: Schema.Literal("circle"),
    x: Schema.Number,
    y: Schema.Number,
    radius: Schema.Number,
    label: Schema.optional(Schema.String),
    ttlMs: Schema.Number,
  }),
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: Schema.Literal("arrow"),
    from: HaloPoint,
    to: HaloPoint,
    label: Schema.optional(Schema.String),
    ttlMs: Schema.Number,
  }),
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: Schema.Literal("rect"),
    rect: HaloRect,
    label: Schema.optional(Schema.String),
    ttlMs: Schema.Number,
  }),
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: Schema.Literal("text"),
    x: Schema.Number,
    y: Schema.Number,
    text: Schema.String,
    ttlMs: Schema.Number,
  }),
  Schema.Struct({
    id: TrimmedNonEmptyString,
    kind: Schema.Literal("stroke"),
    points: Schema.Array(HaloPoint),
    label: Schema.optional(Schema.String),
    ttlMs: Schema.Number,
  }),
]);
export type HaloOverlayShape = typeof HaloOverlayShape.Type;

export const HaloHudPhase = Schema.Literals([
  "starting",
  "listening",
  "hearing",
  "transcribing",
  "thinking",
  "acting",
  "speaking",
  "awaiting_approval",
  "muted",
  "error",
]);
export type HaloHudPhase = typeof HaloHudPhase.Type;

export const HaloOverlayEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ink.update"),
    state: HaloInkState,
    x: Schema.optional(Schema.Number),
    y: Schema.optional(Schema.Number),
    label: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("ink.click"),
    x: Schema.Number,
    y: Schema.Number,
    button: Schema.Literals(["left", "right", "middle"]),
  }),
  Schema.Struct({
    type: Schema.Literal("ink.pause"),
    reason: Schema.Literals(["user_input", "killed", "disarmed"]),
  }),
  Schema.Struct({
    type: Schema.Literal("shape.add"),
    shape: HaloOverlayShape,
  }),
  Schema.Struct({
    type: Schema.Literal("shape.clear"),
  }),
  Schema.Struct({
    type: Schema.Literal("approval.show"),
    approval: HaloPendingApproval,
  }),
  Schema.Struct({
    type: Schema.Literal("approval.hide"),
    id: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("hud.state"),
    visible: Schema.Boolean,
    phase: HaloHudPhase,
    level: Schema.optional(Schema.Finite),
    outputLevel: Schema.optional(Schema.Finite),
    transcript: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    receipt: Schema.optional(Schema.String),
    muted: Schema.optional(Schema.Boolean),
  }),
]);
export type HaloOverlayEvent = typeof HaloOverlayEvent.Type;

// ── WS RPC Inputs & Outputs ───────────────────────────────────────────────

export const HaloSetArmedInput = Schema.Struct({
  armed: Schema.Boolean,
});
export type HaloSetArmedInput = typeof HaloSetArmedInput.Type;

export const HaloKillInput = Schema.Struct({
  disarm: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
});
export type HaloKillInput = typeof HaloKillInput.Type;

export const HaloKillResult = Schema.Struct({
  cancelledRequests: NonNegativeInt,
  deniedApprovals: NonNegativeInt,
  state: HaloStateSnapshot,
});
export type HaloKillResult = typeof HaloKillResult.Type;

export const HaloUpdateSettingsInput = Schema.Struct({
  observeAfterAction: Schema.optional(Schema.Boolean),
  coordinateRuler: Schema.optional(Schema.Boolean),
  setOfMark: Schema.optional(Schema.Boolean),
  compactScreenshots: Schema.optional(Schema.Boolean),
  interactiveAxOnly: Schema.optional(Schema.Boolean),
  browserFastPath: Schema.optional(Schema.Boolean),
  overlayEnabled: Schema.optional(Schema.Boolean),
  includeInLeanProfile: Schema.optional(Schema.Boolean),
  customHandsOffApps: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  voiceEngine: Schema.optional(HaloVoiceEngine),
  voiceId: Schema.optional(HaloVoicePresetId),
  voiceSpeed: Schema.optional(Schema.Finite),
  incognitoShield: Schema.optional(Schema.Boolean),
  secretRedaction: Schema.optional(Schema.Boolean),
  promptInjectionGuard: Schema.optional(Schema.Boolean),
  bargeInEnabled: Schema.optional(Schema.Boolean),
  approvalMode: Schema.optional(HaloApprovalMode),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  spokenMicroFeedback: Schema.optional(Schema.Boolean),
  observationBoundActions: Schema.optional(Schema.Boolean),
  maxActionsPerSession: Schema.optional(NonNegativeInt),
  maxConsecutiveErrors: Schema.optional(NonNegativeInt),
  grounderMode: Schema.optional(HaloGrounderMode),
  grounderServerId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  grounderModel: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  grounderProfile: Schema.optional(HaloGrounderProfile),
  grounderMaxImageEdge: Schema.optional(NonNegativeInt),
  grounderRefineCrop: Schema.optional(Schema.Boolean),
});
export type HaloUpdateSettingsInput = typeof HaloUpdateSettingsInput.Type;

export const HaloLocalProcedureInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("open_app"),
    app: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("open_url"),
    url: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    direction: Schema.Literals(["up", "down", "left", "right"]),
    amount: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 40 }))),
  }),
  Schema.Struct({
    kind: Schema.Literal("nav_shortcut"),
    action: Schema.Literals(["back", "forward", "refresh", "new_tab", "zoom_in", "zoom_out"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("volume"),
    action: Schema.Literals(["up", "down", "mute", "unmute"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("click_label"),
    name: TrimmedNonEmptyString,
    button: Schema.optional(Schema.Literals(["left", "right"])),
    count: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 }))),
  }),
  Schema.Struct({
    kind: Schema.Literal("type_text"),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("press_key"),
    combo: TrimmedNonEmptyString,
  }),
]);
export type HaloLocalProcedureInput = typeof HaloLocalProcedureInput.Type;

export const HaloLocalProcedureResult = Schema.Struct({
  ok: Schema.Boolean,
  summary: Schema.String,
  ms: NonNegativeInt,
  engine: Schema.Literal("local"),
});
export type HaloLocalProcedureResult = typeof HaloLocalProcedureResult.Type;

export const HaloSaveWorkflowInput = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString),
  name: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  markRun: Schema.optional(Schema.Boolean),
});
export type HaloSaveWorkflowInput = typeof HaloSaveWorkflowInput.Type;

export const HaloDeleteWorkflowInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type HaloDeleteWorkflowInput = typeof HaloDeleteWorkflowInput.Type;

export const HaloRequestPermissionInput = Schema.Struct({
  which: Schema.Literals(["accessibility", "screenRecording", "all"]),
});
export type HaloRequestPermissionInput = typeof HaloRequestPermissionInput.Type;

export const HaloResolveApprovalInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  decision: Schema.Literals(["allow", "deny"]),
  grantForConversation: Schema.optional(Schema.Boolean),
});
export type HaloResolveApprovalInput = typeof HaloResolveApprovalInput.Type;

export const HaloRevokeGrantInput = Schema.Struct({
  /** Specific grant key, or `"all"` to revoke every active grant. */
  key: TrimmedNonEmptyString,
});
export type HaloRevokeGrantInput = typeof HaloRevokeGrantInput.Type;

export const HaloTestScreenshotResult = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  dataUrl: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
  displayId: Schema.Number,
  scale: Schema.Number,
  ms: Schema.Number,
});
export type HaloTestScreenshotResult = typeof HaloTestScreenshotResult.Type;

export const HaloTestLocateInput = Schema.Struct({
  target: TrimmedNonEmptyString,
  role: Schema.optional(Schema.String),
  regionHint: Schema.optional(Schema.String),
  strategy: Schema.optional(Schema.Literals(["auto", "ax_only", "visual_only"])),
});
export type HaloTestLocateInput = typeof HaloTestLocateInput.Type;

export const HaloTestLocateResult = Schema.Struct({
  found: Schema.Boolean,
  strategy: Schema.optional(Schema.NullOr(HaloGrounderStrategy)),
  point: Schema.optional(Schema.NullOr(HaloPoint)),
  confidence: Schema.optional(Schema.NullOr(Schema.Number)),
  latencyMs: Schema.optional(Schema.NullOr(Schema.Number)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  serverName: Schema.optional(Schema.NullOr(Schema.String)),
  message: Schema.optional(Schema.NullOr(Schema.String)),
});
export type HaloTestLocateResult = typeof HaloTestLocateResult.Type;

export const HaloLiveContextResult = Schema.Struct({
  app: Schema.NullOr(Schema.String),
  windowTitle: Schema.NullOr(Schema.String),
  browserUrl: Schema.NullOr(Schema.String),
  compactControls: Schema.Array(Schema.String),
  capturedAt: Schema.Number,
});
export type HaloLiveContextResult = typeof HaloLiveContextResult.Type;

// ── Errors ────────────────────────────────────────────────────────────────

export class HaloError extends Schema.TaggedError<HaloError>()("HaloError", {
  code: Schema.Literals([
    "unsupported_platform",
    "helper_unavailable",
    "disarmed",
    "permission_denied",
    "guard_refused",
    "approval_denied",
    "approval_expired",
    "stale_frame",
    "ambiguous_outcome",
    "budget_exceeded",
    "busy",
    "focus_moved",
    "not_found",
    "bad_request",
    "timeout",
    "cancelled",
    "internal",
  ]),
  message: Schema.String,
}) {
  override get message(): string {
    return super.message;
  }
}

// ── MCP Tool Schemas (Provider-Agnostic HALO Toolkit) ─────────────────

export const HaloToolImagePayload = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
});
export type HaloToolImagePayload = typeof HaloToolImagePayload.Type;

export const HaloScreenshotInput = Schema.Struct({
  display: Schema.optional(
    Schema.String.annotate({
      description:
        "Display id (as string, e.g. '1'), 'main', or 'cursor' (default: display containing cursor).",
    }),
  ),
  quick: Schema.optional(
    Schema.Boolean.annotate({
      description: "Use faster reduced-resolution capture (~1.1 MP) for quick orientation.",
    }),
  ),
  fullRes: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Force full-resolution capture (2000px max edge / 2.5 MP) even when compactScreenshots is enabled.",
    }),
  ),
  ruler: Schema.optional(
    Schema.Boolean.annotate({
      description: "Draw a pixel coordinate ruler border on the screenshot.",
    }),
  ),
  setOfMark: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Overlay numbered Set-of-Mark [1..N] bounding-box tags on interactive controls and append a compact legend (defaults to HALO settings).",
    }),
  ),
});
export type HaloScreenshotInput = typeof HaloScreenshotInput.Type;

export const HaloScreenshotOutput = Schema.Struct({
  displayId: Schema.Number,
  width: NonNegativeInt,
  height: NonNegativeInt,
  scale: Schema.Number,
  points: HaloRect,
  frameId: Schema.optional(Schema.Number),
  observationId: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  screenshot: HaloToolImagePayload,
});
export type HaloScreenshotOutput = typeof HaloScreenshotOutput.Type;

export const HaloZoomInput = Schema.Struct({
  region: Schema.Array(Schema.Finite).check(Schema.isMinLength(4), Schema.isMaxLength(4)).annotate({
    description: "[x0, y0, x1, y1] in pixels of the latest screenshot.",
  }),
});
export type HaloZoomInput = typeof HaloZoomInput.Type;

export const HaloTextOutput = Schema.Struct({
  ok: Schema.Boolean,
  text: Schema.String,
  observationId: Schema.optional(Schema.String),
  now: Schema.optional(Schema.String),
  needsConfirmation: Schema.optional(Schema.Boolean),
  pendingApprovalId: Schema.optional(Schema.String),
});
export type HaloTextOutput = typeof HaloTextOutput.Type;

export const HaloClickInput = Schema.Struct({
  x: Schema.optional(
    Schema.Finite.annotate({
      description:
        "X coordinate (defaults to screenshot pixels when a screenshot exists, or macOS global points otherwise; pass coordSpace to be explicit).",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description:
        "Y coordinate (defaults to screenshot pixels when a screenshot exists, or macOS global points otherwise; pass coordSpace to be explicit).",
    }),
  ),
  coordSpace: Schema.optional(
    HaloCoordSpace.annotate({
      description:
        "Explicit coordinate space for x/y: 'pixels' (latest screenshot pixels), 'points' (macOS global points), or 'norm1000' (0..1000 normalized over latest screenshot).",
    }),
  ),
  controlIndex: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Optional control index from halo_ax_tree instead of raw x/y coordinates.",
    }),
  ),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  count: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  modifiers: Schema.optional(Schema.String),
  reviewNote: Schema.optional(
    Schema.String.annotate({
      description: "Describe consequential intent upfront so the user can approve cleanly.",
    }),
  ),
  observationId: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional observation token from the latest HALO read to guard against UI drift.",
    }),
  ),
});
export type HaloClickInput = typeof HaloClickInput.Type;

export const HaloLocateInput = Schema.Struct({
  target: TrimmedNonEmptyString.annotate({
    description:
      "Semantic description of the UI control to locate (e.g. 'blue Reply button in bottom right', 'Search input', 'Close tab icon').",
  }),
  role: Schema.optional(
    Schema.String.annotate({
      description: "Optional control role hint (button, link, field, checkbox, tab, menu item).",
    }),
  ),
  regionHint: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional screen region hint (e.g. 'top-left', 'toolbar', 'sidebar', 'bottom-right', 'center').",
    }),
  ),
  app: Schema.optional(
    Schema.String.annotate({
      description: "Optional running application name for AX lookup.",
    }),
  ),
  strategy: Schema.optional(
    Schema.Literals(["auto", "ax_only", "visual_only"]).annotate({
      description:
        "Grounding strategy override ('auto' tries AX/DOM fast-path then visual grounder; 'visual_only' forces the vision grounder model).",
    }),
  ),
  annotate: Schema.optional(
    Schema.Boolean.annotate({
      description: "Draw a brief fading click-through reticle on the located target.",
    }),
  ),
});
export type HaloLocateInput = typeof HaloLocateInput.Type;

export const HaloClickTargetInput = Schema.Struct({
  target: TrimmedNonEmptyString.annotate({
    description:
      "Semantic description of the UI control to click (e.g. 'Reply button', 'Search bar', 'blue Save button'). Resolved via HALO's dual-model grounder (AX/DOM fast-path + dedicated visual grounder).",
  }),
  role: Schema.optional(
    Schema.String.annotate({
      description: "Optional control role hint (button, link, field, checkbox, tab, menu item).",
    }),
  ),
  regionHint: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional screen region hint (e.g. 'top-left', 'toolbar', 'sidebar', 'bottom-right', 'center').",
    }),
  ),
  strategy: Schema.optional(
    Schema.Literals(["auto", "ax_only", "visual_only"]).annotate({
      description:
        "Grounding strategy override ('auto' tries AX/DOM fast-path then visual grounder; 'visual_only' forces the vision grounder model).",
    }),
  ),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  count: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  modifiers: Schema.optional(Schema.String),
  reviewNote: Schema.optional(
    Schema.String.annotate({
      description: "Describe consequential intent upfront so the user can approve cleanly.",
    }),
  ),
  observationId: Schema.optional(
    Schema.String.annotate({
      description: "Optional observation token from a prior HALO read to guard against UI drift.",
    }),
  ),
});
export type HaloClickTargetInput = typeof HaloClickTargetInput.Type;

export const HaloClickElementInput = Schema.Struct({
  name: TrimmedNonEmptyString.annotate({
    description: "Visible label of the UI control on the front window (e.g. 'Save', 'Continue').",
  }),
  role: Schema.optional(
    Schema.String.annotate({
      description: "Optional control role filter (button, link, checkbox, tab, menu item, field).",
    }),
  ),
  button: Schema.optional(Schema.Literals(["left", "right"])),
  count: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 }))),
  reviewNote: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
});
export type HaloClickElementInput = typeof HaloClickElementInput.Type;

export const HaloDragInput = Schema.Struct({
  fromX: Schema.Finite,
  fromY: Schema.Finite,
  toX: Schema.Finite,
  toY: Schema.Finite,
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  modifiers: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 5000 }))),
  observationId: Schema.optional(Schema.String),
});
export type HaloDragInput = typeof HaloDragInput.Type;

export const HaloScrollInput = Schema.Struct({
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  direction: Schema.Literals(["up", "down", "left", "right"]),
  amount: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 40 })).annotate({
    description: "Scroll wheel notches (1-40).",
  }),
  modifiers: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
});
export type HaloScrollInput = typeof HaloScrollInput.Type;

export const HaloTypeInput = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
  strategy: Schema.optional(Schema.Literals(["auto", "ax", "keystrokes", "paste"])),
  reviewNote: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
});
export type HaloTypeInput = typeof HaloTypeInput.Type;

export const HaloKeyInput = Schema.Struct({
  combo: TrimmedNonEmptyString.annotate({
    description: "Key or chord such as 'Return', 'Escape', 'cmd+s', 'cmd+shift+p', 'Down'.",
  }),
  repeat: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  reviewNote: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
});
export type HaloKeyInput = typeof HaloKeyInput.Type;

export const HaloAppInput = Schema.Struct({
  action: Schema.Literals(["open", "focus"]),
  name: TrimmedNonEmptyString.annotate({
    description: "Application localized name or bundle id (e.g. 'Safari', 'Slack', 'Finder').",
  }),
  activate: Schema.optional(Schema.Boolean),
});
export type HaloAppInput = typeof HaloAppInput.Type;

export const HaloFindElementInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  role: Schema.optional(Schema.String),
  app: Schema.optional(Schema.String),
});
export type HaloFindElementInput = typeof HaloFindElementInput.Type;

export const HaloElementAtInput = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export type HaloElementAtInput = typeof HaloElementAtInput.Type;

export const HaloAxTreeInput = Schema.Struct({
  app: Schema.optional(Schema.String),
  maxNodes: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1500 }))),
  maxDepth: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))),
  interactiveOnly: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Filter tree to deduplicated interactive controls only (defaults to HALO settings; pass false for raw AX tree).",
    }),
  ),
});
export type HaloAxTreeInput = typeof HaloAxTreeInput.Type;

const HaloRunStepSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("click"),
    ...HaloClickInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("click_element"),
    ...HaloClickElementInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("click_target"),
    ...HaloClickTargetInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("type"),
    ...HaloTypeInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    ...HaloKeyInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    ...HaloScrollInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("app"),
    ...HaloAppInput.fields,
  }),
  Schema.Struct({
    kind: Schema.Literal("wait"),
    ms: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 2_000 })),
  }),
]);

export const HaloRunStepsInput = Schema.Struct({
  steps: Schema.Array(HaloRunStepSchema)
    .check(Schema.isMinLength(1), Schema.isMaxLength(10))
    .annotate({
      description:
        "Sequential micro-batch of 1-10 HALO desktop steps. Stops immediately on first error, refusal, or confirmation hold.",
    }),
  observationId: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional initial observation token from a prior HALO read to guard against UI drift before step 1.",
    }),
  ),
});
export type HaloRunStepsInput = typeof HaloRunStepsInput.Type;

export const HaloBrowserReadInput = Schema.Struct({
  app: Schema.optional(
    Schema.String.annotate({
      description:
        "Browser name ('Safari', 'Google Chrome', 'Arc', 'Brave Browser'). Defaults to frontmost browser.",
    }),
  ),
});
export type HaloBrowserReadInput = typeof HaloBrowserReadInput.Type;

export const HaloBrowserFindInput = Schema.Struct({
  text: TrimmedNonEmptyString,
  app: Schema.optional(Schema.String),
});
export type HaloBrowserFindInput = typeof HaloBrowserFindInput.Type;

export const HaloBrowserClickInput = Schema.Struct({
  text: Schema.optional(Schema.String),
  selector: Schema.optional(Schema.String),
  app: Schema.optional(Schema.String),
  reviewNote: Schema.optional(Schema.String),
  observationId: Schema.optional(Schema.String),
});
export type HaloBrowserClickInput = typeof HaloBrowserClickInput.Type;

export const HaloAnnotatePoint = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export type HaloAnnotatePoint = typeof HaloAnnotatePoint.Type;

export const HaloAnnotateInput = Schema.Struct({
  kind: Schema.Literals(["circle", "arrow", "rect", "text", "stroke", "clear"]),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  radius: Schema.optional(Schema.Finite),
  toX: Schema.optional(Schema.Finite),
  toY: Schema.optional(Schema.Finite),
  width: Schema.optional(Schema.Finite),
  height: Schema.optional(Schema.Finite),
  points: Schema.optional(
    Schema.Array(HaloAnnotatePoint).annotate({
      description: "Stroke vertices as [{x, y}, ...] in pixels of the latest screenshot.",
    }),
  ),
  label: Schema.optional(Schema.String),
  ttlMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 60_000 }))),
});
export type HaloAnnotateInput = typeof HaloAnnotateInput.Type;

// ── WebSocket RPC Definitions ─────────────────────────────────────────────

const HaloRpcErrors = Schema.Union([HaloError, EnvironmentAuthorizationError]);

export const WsHaloGetStateRpc = Rpc.make(HALO_WS_METHODS.haloGetState, {
  payload: Schema.Struct({}),
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloSetArmedRpc = Rpc.make(HALO_WS_METHODS.haloSetArmed, {
  payload: HaloSetArmedInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloKillRpc = Rpc.make(HALO_WS_METHODS.haloKill, {
  payload: HaloKillInput,
  success: HaloKillResult,
  error: HaloRpcErrors,
});

export const WsHaloUpdateSettingsRpc = Rpc.make(HALO_WS_METHODS.haloUpdateSettings, {
  payload: HaloUpdateSettingsInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloCheckPermissionsRpc = Rpc.make(HALO_WS_METHODS.haloCheckPermissions, {
  payload: Schema.Struct({}),
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloRequestPermissionRpc = Rpc.make(HALO_WS_METHODS.haloRequestPermission, {
  payload: HaloRequestPermissionInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloRestartHelpersRpc = Rpc.make(HALO_WS_METHODS.haloRestartHelpers, {
  payload: Schema.Struct({}),
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloResolveApprovalRpc = Rpc.make(HALO_WS_METHODS.haloResolveApproval, {
  payload: HaloResolveApprovalInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloRevokeGrantRpc = Rpc.make(HALO_WS_METHODS.haloRevokeGrant, {
  payload: HaloRevokeGrantInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloClearAnnotationsRpc = Rpc.make(HALO_WS_METHODS.haloClearAnnotations, {
  payload: Schema.Struct({}),
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloTestScreenshotRpc = Rpc.make(HALO_WS_METHODS.haloTestScreenshot, {
  payload: Schema.Struct({
    quick: Schema.optional(Schema.Boolean),
    ruler: Schema.optional(Schema.Boolean),
  }),
  success: HaloTestScreenshotResult,
  error: HaloRpcErrors,
});

export const WsHaloTestLocateRpc = Rpc.make(HALO_WS_METHODS.haloTestLocate, {
  payload: HaloTestLocateInput,
  success: HaloTestLocateResult,
  error: HaloRpcErrors,
});

export const WsHaloLiveContextRpc = Rpc.make(HALO_WS_METHODS.haloLiveContext, {
  payload: Schema.Struct({}),
  success: HaloLiveContextResult,
  error: HaloRpcErrors,
});

export const WsHaloRunLocalProcedureRpc = Rpc.make(HALO_WS_METHODS.haloRunLocalProcedure, {
  payload: HaloLocalProcedureInput,
  success: HaloLocalProcedureResult,
  error: HaloRpcErrors,
});

export const WsHaloSaveWorkflowRpc = Rpc.make(HALO_WS_METHODS.haloSaveWorkflow, {
  payload: HaloSaveWorkflowInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloDeleteWorkflowRpc = Rpc.make(HALO_WS_METHODS.haloDeleteWorkflow, {
  payload: HaloDeleteWorkflowInput,
  success: HaloStateSnapshot,
  error: HaloRpcErrors,
});

export const WsHaloSubscribeStateRpc = Rpc.make(HALO_WS_METHODS.haloSubscribeState, {
  payload: Schema.Struct({}),
  success: HaloStateSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsHaloSubscribeOverlayRpc = Rpc.make(HALO_WS_METHODS.haloSubscribeOverlay, {
  payload: Schema.Struct({}),
  success: HaloOverlayEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});
