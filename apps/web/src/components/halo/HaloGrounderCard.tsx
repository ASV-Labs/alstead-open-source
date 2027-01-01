import type {
  HaloGrounderMode,
  HaloGrounderProfile,
  HaloGrounderStatus,
  HaloGrounderStrategy,
  HaloSettings,
  HaloUpdateSettingsInput,
  InferenceServerModel,
  InferenceServerSnapshot,
  InferenceServerStatus,
} from "@alstead/contracts";
import { AlertTriangleIcon, CrosshairIcon, EyeIcon, ServerIcon, XCircleIcon } from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";

const AUTO_OPTION_VALUE = "__auto__";

const GROUNDER_MAX_IMAGE_EDGE_PRESETS = [960, 1280, 1600, 2000] as const;

interface HaloGrounderModeOption {
  readonly id: HaloGrounderMode;
  readonly label: string;
  readonly description: string;
}

const GROUNDER_MODE_OPTIONS: ReadonlyArray<HaloGrounderModeOption> = [
  {
    id: "hybrid",
    label: "Hybrid",
    description:
      "Tries native Accessibility / UI Automation and Browser DOM first, then falls back to the visual grounder.",
  },
  {
    id: "auto",
    label: "Auto",
    description:
      "Automatically balances AX / DOM fast-path and visual grounding based on target context.",
  },
  {
    id: "visual_only",
    label: "Visual Only",
    description: "Always locates UI controls with the visual grounder model from screenshots.",
  },
  {
    id: "ax_only",
    label: "AX Only",
    description: "Uses Accessibility and Browser DOM only; never calls a visual grounder model.",
  },
  {
    id: "off",
    label: "Off",
    description: "Disables semantic target grounding (halo_locate / halo_click_target).",
  },
];

interface HaloGrounderProfileOption {
  readonly id: HaloGrounderProfile;
  readonly label: string;
  readonly description: string;
}

const GROUNDER_PROFILE_OPTIONS: ReadonlyArray<HaloGrounderProfileOption> = [
  {
    id: "auto",
    label: "Auto",
    description: "Detects the best prompt template and coordinate parser from the active model ID.",
  },
  {
    id: "ui-tars",
    label: "UI-TARS",
    description: "Dedicated GUI grounder format (UI-TARS, OS-Atlas, UGround, Aria-UI, ShowUI).",
  },
  {
    id: "qwen-vl",
    label: "Qwen-VL",
    description: "Qwen2.5-VL / Qwen3-VL / GroundGUI spatial coordinate format.",
  },
  {
    id: "generic",
    label: "Generic",
    description: "General vision-language models (Gemma, LLaVA, Pixtral) using JSON coordinates.",
  },
];

const STRATEGY_LABELS: Record<HaloGrounderStrategy, string> = {
  ax: "AX",
  browser_dom: "Browser DOM",
  visual_grounder: "Visual Grounder",
  visual_refined: "Visual Refined",
};

const PROFILE_LABELS: Record<HaloGrounderProfile, string> = {
  auto: "Auto",
  "ui-tars": "UI-TARS",
  "qwen-vl": "Qwen-VL",
  generic: "Generic",
};

const SERVER_STATUS_LABELS: Record<InferenceServerStatus, string> = {
  ready: "Ready",
  checking: "Checking",
  unreachable: "Unreachable",
  error: "Error",
};

const DEDICATED_GROUNDER_PATTERN =
  /\b(?:ui[-_]?tars|os[-_]?atlas|uground|seeclick|aria[-_]?ui|showui|aguvis|omni[-_]?parser|groundgui|gui[-_]?actor)\b/i;
const VISION_MODEL_NAME_PATTERN =
  /(?:qwen(?:2\.5|3(?:\.\d+)?)[-_]?(?:vl|omni)|qwen3\.[568]|gemma[-_ ]?[34]|llava|pixtral|minicpm[-_]?v|llama[-_ ]?3\.2[-_ ]?vision|internvl|moondream|molmo|kimi[-_ ]?vl|glm[-_ ]?4\.?\d*v)/i;

type GrounderModelVisionTier = "grounder" | "vision" | "unknown" | "text_only";

function classifyGrounderModelVision(model: InferenceServerModel): GrounderModelVisionTier {
  const imageSupport = model.capabilities?.image;
  if (imageSupport?.supported === false) {
    return "text_only";
  }
  if (DEDICATED_GROUNDER_PATTERN.test(model.id)) {
    return "grounder";
  }
  if (imageSupport?.supported === true || VISION_MODEL_NAME_PATTERN.test(model.id)) {
    return "vision";
  }
  return "unknown";
}

function isVisionCapableGrounderModel(model: InferenceServerModel): boolean {
  const tier = classifyGrounderModelVision(model);
  return tier === "grounder" || tier === "vision";
}

const TIER_ORDER: Record<GrounderModelVisionTier, number> = {
  grounder: 0,
  vision: 1,
  unknown: 2,
  text_only: 3,
};

interface GrounderModelCandidate {
  readonly id: string;
  readonly tier: GrounderModelVisionTier;
  readonly quantization?: string | undefined;
}

function collectModelCandidates(
  inferenceServers: ReadonlyArray<InferenceServerSnapshot>,
  selectedServerId: string | null,
): ReadonlyArray<GrounderModelCandidate> {
  const scopedServers =
    selectedServerId !== null
      ? inferenceServers.filter((server) => server.id === selectedServerId)
      : inferenceServers;

  const byId = new Map<string, GrounderModelCandidate>();
  for (const server of scopedServers) {
    for (const model of server.models) {
      const tier = classifyGrounderModelVision(model);
      const existing = byId.get(model.id);
      if (!existing || TIER_ORDER[tier] < TIER_ORDER[existing.tier]) {
        byId.set(model.id, {
          id: model.id,
          tier,
          quantization: model.quantization,
        });
      }
    }
  }

  return [...byId.values()].toSorted((a, b) => {
    const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
    if (tierDiff !== 0) return tierDiff;
    return a.id.localeCompare(b.id);
  });
}

function countVisionModels(server: InferenceServerSnapshot): number {
  let count = 0;
  for (const model of server.models) {
    if (isVisionCapableGrounderModel(model)) {
      count += 1;
    }
  }
  return count;
}

function formatServerSummary(server: InferenceServerSnapshot): string {
  const statusLabel = server.enabled ? SERVER_STATUS_LABELS[server.status] : "Disabled";
  const visionCount = countVisionModels(server);
  const modelText =
    visionCount > 0
      ? `${visionCount} vision`
      : server.models.length > 0
        ? `${server.models.length} models`
        : "no models";
  return `${server.displayName} · ${statusLabel} (${modelText})`;
}

export interface HaloGrounderTestLocateResult {
  readonly found: boolean;
  readonly strategy?: HaloGrounderStrategy | null | undefined;
  readonly point?: { readonly x: number; readonly y: number } | null | undefined;
  readonly confidence?: number | null | undefined;
  readonly latencyMs?: number | null | undefined;
  readonly model?: string | null | undefined;
  readonly serverName?: string | null | undefined;
  readonly message?: string | null | undefined;
}

export type HaloGrounderTestLocateHandler = (
  target: string,
) => Promise<HaloGrounderTestLocateResult | null>;

interface HaloGrounderCardProps {
  readonly settings: HaloSettings;
  readonly status?: HaloGrounderStatus | undefined;
  readonly inferenceServers: ReadonlyArray<InferenceServerSnapshot>;
  readonly disabled: boolean;
  readonly onUpdateSettings: (patch: HaloUpdateSettingsInput) => Promise<unknown> | void;
  /** Optional Phase 2 RPC seam for running a live semantic locate test from the Control Center. */
  readonly onTestLocate?: HaloGrounderTestLocateHandler | undefined;
}

type TestLocateFeedback =
  | {
      readonly kind: "result";
      readonly target: string;
      readonly result: HaloGrounderTestLocateResult;
    }
  | { readonly kind: "error"; readonly target: string; readonly message: string };

export function HaloGrounderCard({
  settings,
  status,
  inferenceServers,
  disabled,
  onUpdateSettings,
  onTestLocate,
}: HaloGrounderCardProps) {
  const [locateDraft, setLocateDraft] = useState("");
  const [locating, setLocating] = useState(false);
  const [testFeedback, setTestFeedback] = useState<TestLocateFeedback | null>(null);
  const mountedRef = useRef(true);

  const serverLabelId = useId();
  const modelLabelId = useId();
  const refineCropDescId = useId();
  const testLocateInputId = useId();
  const testLocateHintId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveMode = status?.mode ?? settings.grounderMode;
  const visualInactive = effectiveMode === "off" || effectiveMode === "ax_only";

  const availabilityBadge = useMemo(() => {
    if (effectiveMode === "off") {
      return { label: "Off", variant: "secondary" as const };
    }
    if (effectiveMode === "ax_only") {
      return { label: "AX / DOM Only", variant: "info" as const };
    }
    if (status?.available) {
      return { label: "Ready", variant: "success" as const };
    }
    return { label: "Unavailable", variant: "warning" as const };
  }, [effectiveMode, status?.available]);

  const activeModeOption =
    GROUNDER_MODE_OPTIONS.find((option) => option.id === settings.grounderMode) ??
    GROUNDER_MODE_OPTIONS[0]!;
  const activeProfileOption =
    GROUNDER_PROFILE_OPTIONS.find((option) => option.id === settings.grounderProfile) ??
    GROUNDER_PROFILE_OPTIONS[0]!;

  const modelCandidates = useMemo(
    () => collectModelCandidates(inferenceServers, settings.grounderServerId),
    [inferenceServers, settings.grounderServerId],
  );

  const selectedServer = useMemo(
    () =>
      settings.grounderServerId !== null
        ? (inferenceServers.find((server) => server.id === settings.grounderServerId) ?? null)
        : null,
    [inferenceServers, settings.grounderServerId],
  );

  const missingSavedServer = settings.grounderServerId !== null && selectedServer === null;
  const missingSavedModel =
    settings.grounderModel !== null &&
    !modelCandidates.some((candidate) => candidate.id === settings.grounderModel);

  const selectedServerLabel =
    settings.grounderServerId === null
      ? "Auto-select best local server"
      : selectedServer
        ? formatServerSummary(selectedServer)
        : `${settings.grounderServerId} (not registered)`;

  const selectedModelLabel =
    settings.grounderModel === null
      ? "Auto-select best local model"
      : missingSavedModel
        ? `${settings.grounderModel} (saved)`
        : settings.grounderModel;

  const resolvedServerText =
    status?.resolvedServerName ??
    status?.resolvedServerId ??
    (visualInactive ? "Not used" : "Auto — none ready");
  const resolvedModelText =
    status?.resolvedModel ?? (visualInactive ? "Not used" : "None detected");
  const resolvedProfileText = PROFILE_LABELS[status?.resolvedProfile ?? settings.grounderProfile];

  const handleServerChange = (value: string | null) => {
    const nextServerId = value === null || value === AUTO_OPTION_VALUE ? null : value;
    if (nextServerId === settings.grounderServerId) return;
    if (nextServerId !== null && settings.grounderModel !== null) {
      const targetServer = inferenceServers.find((server) => server.id === nextServerId);
      const hasCurrentModel =
        targetServer !== undefined &&
        targetServer.models.some((model) => model.id === settings.grounderModel);
      if (targetServer && targetServer.models.length > 0 && !hasCurrentModel) {
        void onUpdateSettings({ grounderServerId: nextServerId, grounderModel: null });
        return;
      }
    }
    void onUpdateSettings({ grounderServerId: nextServerId });
  };

  const handleModelChange = (value: string | null) => {
    const nextModel = value === null || value === AUTO_OPTION_VALUE ? null : value;
    if (nextModel === settings.grounderModel) return;
    void onUpdateSettings({ grounderModel: nextModel });
  };

  const testLocateWired = typeof onTestLocate === "function";
  const testLocateDisabled = disabled || !testLocateWired || locating || effectiveMode === "off";

  const handleSubmitTestLocate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!onTestLocate || testLocateDisabled) return;
    const trimmed = locateDraft.trim();
    if (trimmed.length === 0) return;

    setLocating(true);
    try {
      const result = await onTestLocate(trimmed);
      if (!mountedRef.current) return;
      if (result !== null) {
        setTestFeedback({ kind: "result", target: trimmed, result });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const message =
        err instanceof Error && err.message.trim().length > 0 ? err.message : "Test locate failed.";
      setTestFeedback({ kind: "error", target: trimmed, message });
    } finally {
      if (mountedRef.current) {
        setLocating(false);
      }
    }
  };

  return (
    <section
      className="rounded-xl border border-border bg-card p-5 shadow-xs"
      data-testid="halo-grounder-section"
    >
      {/* 1. Live Status Header */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <CrosshairIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">Visual Grounder</h2>
            <Badge
              variant={availabilityBadge.variant}
              size="sm"
              data-testid="halo-grounder-availability-badge"
            >
              {availabilityBadge.label}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Dual-model Planner + Grounder backend for{" "}
            <code className="font-mono text-foreground">halo_locate</code> and{" "}
            <code className="font-mono text-foreground">halo_click_target</code>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {status?.lastStrategy ? (
            <Badge variant="info" size="sm" data-testid="halo-grounder-last-strategy">
              Last: {STRATEGY_LABELS[status.lastStrategy]}
            </Badge>
          ) : null}
          {status?.lastLatencyMs !== null && status?.lastLatencyMs !== undefined ? (
            <Badge variant="outline" size="sm" data-testid="halo-grounder-last-latency">
              {Math.round(status.lastLatencyMs)} ms
            </Badge>
          ) : null}
        </div>
      </div>

      {/* Live resolved backend readout */}
      <div
        className="mb-4 grid gap-3 rounded-lg border border-border/70 bg-muted/30 p-3 sm:grid-cols-2 lg:grid-cols-4"
        data-testid="halo-grounder-status-summary"
      >
        <div className="min-w-0">
          <span className="block text-2xs text-muted-foreground">Resolved Server</span>
          <span className="mt-0.5 block truncate text-xs font-medium text-foreground">
            {resolvedServerText}
          </span>
        </div>
        <div className="min-w-0">
          <span className="block text-2xs text-muted-foreground">Resolved Model</span>
          <span className="mt-0.5 block truncate font-mono text-xs font-medium text-foreground">
            {resolvedModelText}
          </span>
        </div>
        <div className="min-w-0">
          <span className="block text-2xs text-muted-foreground">Resolved Profile</span>
          <span className="mt-0.5 block truncate text-xs font-medium text-foreground">
            {resolvedProfileText}
          </span>
        </div>
        <div className="min-w-0">
          <span className="block text-2xs text-muted-foreground">Last Grounding</span>
          <span className="mt-0.5 block truncate font-mono text-xs font-medium text-foreground">
            {status?.lastStrategy
              ? status.lastLatencyMs !== null && status.lastLatencyMs !== undefined
                ? `${STRATEGY_LABELS[status.lastStrategy]} · ${Math.round(status.lastLatencyMs)} ms`
                : STRATEGY_LABELS[status.lastStrategy]
              : status?.lastLatencyMs !== null && status?.lastLatencyMs !== undefined
                ? `${Math.round(status.lastLatencyMs)} ms`
                : "No locates yet"}
          </span>
        </div>
      </div>

      {/* Warning & Error Banners */}
      {status?.memoryWarning || status?.lastError ? (
        <div className="mb-4 flex flex-col gap-2.5">
          {status.memoryWarning ? (
            <Alert variant="warning" data-testid="halo-grounder-memory-warning">
              <AlertTriangleIcon />
              <AlertTitle>Unified memory headroom warning</AlertTitle>
              <AlertDescription>{status.memoryWarning}</AlertDescription>
            </Alert>
          ) : null}
          {status.lastError ? (
            <Alert variant="error" data-testid="halo-grounder-error-banner">
              <XCircleIcon />
              <AlertTitle>Last grounding error</AlertTitle>
              <AlertDescription>{status.lastError}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}

      {/* 2. Mode & Profile Selectors */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-1.5 text-xs font-medium text-foreground">Grounding Mode</div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Grounding Mode">
            {GROUNDER_MODE_OPTIONS.map((option) => {
              const selected = settings.grounderMode === option.id;
              return (
                <Button
                  key={option.id}
                  type="button"
                  size="xs"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() => void onUpdateSettings({ grounderMode: option.id })}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
          <p className="mt-1.5 text-2xs text-muted-foreground">{activeModeOption.description}</p>
        </div>

        <div>
          <div className="mb-1.5 text-xs font-medium text-foreground">Coordinate Profile</div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Coordinate Profile">
            {GROUNDER_PROFILE_OPTIONS.map((option) => {
              const selected = settings.grounderProfile === option.id;
              return (
                <Button
                  key={option.id}
                  type="button"
                  size="xs"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() => void onUpdateSettings({ grounderProfile: option.id })}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
          <p className="mt-1.5 text-2xs text-muted-foreground">{activeProfileOption.description}</p>
        </div>
      </div>

      {/* 3. Server & Model Pickers */}
      <div className="mt-4 grid gap-4 border-t border-border/60 pt-4 lg:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span
              id={serverLabelId}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground"
            >
              <ServerIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Inference Server
            </span>
            <span className="text-2xs text-muted-foreground">
              {inferenceServers.length} {inferenceServers.length === 1 ? "server" : "servers"}
            </span>
          </div>
          <Select
            value={settings.grounderServerId ?? AUTO_OPTION_VALUE}
            disabled={disabled}
            onValueChange={handleServerChange}
          >
            <SelectTrigger
              size="sm"
              aria-labelledby={serverLabelId}
              data-testid="halo-grounder-server-select"
            >
              <SelectValue>{selectedServerLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={AUTO_OPTION_VALUE}>Auto-select best local server</SelectItem>
              {inferenceServers.map((server) => (
                <SelectItem key={server.id} value={server.id}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate">{server.displayName}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {countVisionModels(server) > 0 ? (
                        <Badge variant="info" size="sm">
                          {countVisionModels(server)} vision
                        </Badge>
                      ) : null}
                      <Badge
                        variant={
                          !server.enabled
                            ? "secondary"
                            : server.status === "ready"
                              ? "success"
                              : server.status === "error"
                                ? "error"
                                : "warning"
                        }
                        size="sm"
                      >
                        {server.enabled ? SERVER_STATUS_LABELS[server.status] : "Disabled"}
                      </Badge>
                    </span>
                  </span>
                </SelectItem>
              ))}
              {missingSavedServer && settings.grounderServerId ? (
                <SelectItem value={settings.grounderServerId}>
                  {settings.grounderServerId} (not registered)
                </SelectItem>
              ) : null}
            </SelectPopup>
          </Select>
          <p className="mt-1.5 text-2xs text-muted-foreground">
            {inferenceServers.length === 0
              ? "No inference servers registered yet. Add a local server in Settings → Local models."
              : "Auto-select prefers ready loopback servers with dedicated GUI grounders or VLMs."}
          </p>
        </div>

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span
              id={modelLabelId}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground"
            >
              <EyeIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Grounder Model
            </span>
            <span className="text-2xs text-muted-foreground">
              {modelCandidates.filter((m) => m.tier === "grounder" || m.tier === "vision").length}{" "}
              vision-capable
            </span>
          </div>
          <Select
            value={settings.grounderModel ?? AUTO_OPTION_VALUE}
            disabled={disabled}
            onValueChange={handleModelChange}
          >
            <SelectTrigger
              size="sm"
              aria-labelledby={modelLabelId}
              data-testid="halo-grounder-model-select"
            >
              <SelectValue>{selectedModelLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={AUTO_OPTION_VALUE}>Auto-select best local model</SelectItem>
              {modelCandidates.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs">{candidate.id}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {candidate.tier === "grounder" ? (
                        <Badge variant="success" size="sm">
                          Grounder · Vision
                        </Badge>
                      ) : candidate.tier === "vision" ? (
                        <Badge variant="info" size="sm">
                          Vision
                        </Badge>
                      ) : candidate.tier === "text_only" ? (
                        <Badge variant="secondary" size="sm">
                          Text-only
                        </Badge>
                      ) : null}
                    </span>
                  </span>
                </SelectItem>
              ))}
              {missingSavedModel && settings.grounderModel ? (
                <SelectItem value={settings.grounderModel}>
                  {settings.grounderModel} (saved)
                </SelectItem>
              ) : null}
            </SelectPopup>
          </Select>
          <p className="mt-1.5 text-2xs text-muted-foreground">
            {modelCandidates.some((m) => m.tier === "grounder" || m.tier === "vision")
              ? "Models marked Vision or Grounder accept screenshots for visual coordinate localization."
              : "No vision-capable local model detected. Install qwen2.5vl:7b in Settings → Local models to enable visual grounding."}
          </p>
        </div>
      </div>

      {/* 4. Grounder Tuning Controls */}
      <div className="mt-4 grid gap-4 border-t border-border/60 pt-4 lg:grid-cols-2 lg:items-center">
        <div>
          <div className="text-xs font-medium text-foreground">Max Image Long Edge</div>
          <p className="mt-0.5 text-2xs text-muted-foreground">
            Caps screenshot resolution sent to the visual grounder to trade off accuracy vs.
            latency.
          </p>
          <div
            className="mt-2 flex flex-wrap gap-1.5"
            role="group"
            aria-label="Grounder Max Image Edge"
          >
            {GROUNDER_MAX_IMAGE_EDGE_PRESETS.map((edge) => {
              const selected = settings.grounderMaxImageEdge === edge;
              return (
                <Button
                  key={edge}
                  type="button"
                  size="xs"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() => void onUpdateSettings({ grounderMaxImageEdge: edge })}
                >
                  {edge} px
                </Button>
              );
            })}
          </div>
        </div>

        <div className="flex items-start justify-between gap-4 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5">
          <div className="min-w-0">
            <label
              htmlFor="halo-setting-grounderRefineCrop"
              className="block cursor-pointer text-xs font-medium text-foreground"
            >
              Retina Refine Crop Pass
            </label>
            <p id={refineCropDescId} className="mt-0.5 text-2xs text-muted-foreground">
              Runs a tight native-resolution crop pass when initial visual grounding confidence is
              borderline.
            </p>
          </div>
          <Switch
            id="halo-setting-grounderRefineCrop"
            checked={settings.grounderRefineCrop}
            disabled={disabled}
            aria-describedby={refineCropDescId}
            onCheckedChange={(checked) => void onUpdateSettings({ grounderRefineCrop: checked })}
          />
        </div>
      </div>

      {/* 5. Optional Test Locate Seam */}
      <div className="mt-4 border-t border-border/60 pt-4">
        <label htmlFor={testLocateInputId} className="block text-xs font-medium text-foreground">
          Test Locate
        </label>
        <form
          onSubmit={(event) => void handleSubmitTestLocate(event)}
          className="mt-1.5 flex items-center gap-2"
        >
          <div className="min-w-0 flex-1">
            <Input
              id={testLocateInputId}
              size="sm"
              value={locateDraft}
              onChange={(event) => setLocateDraft(event.target.value)}
              placeholder="Describe a visible UI control (e.g. blue Reply button)"
              aria-describedby={testLocateHintId}
              disabled={testLocateDisabled}
              data-testid="halo-grounder-test-locate-input"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={testLocateDisabled || locateDraft.trim().length === 0}
            title={
              testLocateWired
                ? effectiveMode === "off"
                  ? "Enable a grounding mode before testing locate"
                  : undefined
                : "Test Locate RPC is not connected yet"
            }
            data-testid="halo-grounder-test-locate-button"
          >
            <CrosshairIcon />
            {locating ? "Locating…" : "Test Locate"}
          </Button>
        </form>
        <p id={testLocateHintId} className="mt-1.5 text-2xs text-muted-foreground">
          {testLocateWired
            ? effectiveMode === "off"
              ? "Switch grounding mode from Off to test semantic target localization."
              : "Runs a live grounder locate check against the current screen without clicking."
            : "Live Test Locate RPC is not wired yet — agents can still call halo_locate and halo_click_target once armed."}
        </p>

        {testFeedback ? (
          <div
            role="status"
            data-testid="halo-grounder-test-locate-result"
            className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs"
          >
            {testFeedback.kind === "error" ? (
              <>
                <Badge variant="error" size="sm">
                  Error
                </Badge>
                <span className="text-destructive-foreground">{testFeedback.message}</span>
              </>
            ) : testFeedback.result.found ? (
              <>
                <Badge variant="success" size="sm">
                  Found
                </Badge>
                {testFeedback.result.point ? (
                  <span className="font-mono text-foreground">
                    ({Math.round(testFeedback.result.point.x)},{" "}
                    {Math.round(testFeedback.result.point.y)})
                  </span>
                ) : null}
                {testFeedback.result.strategy ? (
                  <Badge variant="info" size="sm">
                    {STRATEGY_LABELS[testFeedback.result.strategy]}
                  </Badge>
                ) : null}
                {testFeedback.result.confidence !== null &&
                testFeedback.result.confidence !== undefined ? (
                  <span className="font-mono text-muted-foreground">
                    {Math.round(testFeedback.result.confidence * 100)}% conf
                  </span>
                ) : null}
                {testFeedback.result.latencyMs !== null &&
                testFeedback.result.latencyMs !== undefined ? (
                  <span className="font-mono text-muted-foreground">
                    {Math.round(testFeedback.result.latencyMs)} ms
                  </span>
                ) : null}
                {testFeedback.result.message ? (
                  <span className="text-muted-foreground">{testFeedback.result.message}</span>
                ) : null}
              </>
            ) : (
              <>
                <Badge variant="warning" size="sm">
                  Not Found
                </Badge>
                <span className="text-muted-foreground">
                  {testFeedback.result.message ?? `Could not locate “${testFeedback.target}”.`}
                </span>
                {testFeedback.result.latencyMs !== null &&
                testFeedback.result.latencyMs !== undefined ? (
                  <span className="font-mono text-muted-foreground">
                    {Math.round(testFeedback.result.latencyMs)} ms
                  </span>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
