import {
  DEFAULT_TASK_ROUTING_POLICY,
  TASK_LANES,
  isLocalProviderInstance,
  isPrivateNetworkAddress,
  type AvailableLocalModel,
  type InferenceServerSnapshot,
  type LoadedLocalModel,
  type LocalComputeTelemetrySnapshot,
  type LocalModelBenchmarkEntry,
  type MorningBriefSchedulePolicy,
  type MorningBriefSchedulePolicyPatch,
  type MorningBriefSnapshot,
  type ProviderInstanceInference,
  type ProviderOptionDescriptor,
  type RoutingReceipt,
  type StakesCategory,
  type TaskLane,
  type TaskRoutingLaneModels,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "@alstead/contracts";
import { lexicalStakes } from "@alstead/shared/stakesGuard";

const GIB = 1024 ** 3;

export type EffortPreset = "QUICK" | "THINK" | "DEEP";

export const EFFORT_PRESETS: readonly EffortPreset[] = ["QUICK", "THINK", "DEEP"] as const;

export const EFFORT_PRESET_LABELS: Readonly<Record<EffortPreset, string>> = {
  QUICK: "Quick",
  THINK: "Think",
  DEEP: "Deep",
};

export const EFFORT_PRESET_DESCRIPTIONS: Readonly<Record<EffortPreset, string>> = {
  QUICK: "Fastest responses with minimal reasoning overhead",
  THINK: "Balanced reasoning for everyday coding and reviews",
  DEEP: "Maximum reasoning depth for architecture and hard bugs",
};

export const TASK_LANE_LABELS: Readonly<Record<TaskLane, string>> = {
  quick: "Quick",
  code: "Code",
  deep: "Deep",
  vision: "Vision",
};

export const TASK_LANE_DESCRIPTIONS: Readonly<Record<TaskLane, string>> = {
  quick: "Fast everyday Q&A, greetings, summaries",
  code: "Refactors, debugging, TypeScript/Rust/Python code & diffs",
  deep: "Architecture, formal proofs, multi-step systems & high-stakes tasks",
  vision: "Screenshots, UI mocks, diagrams & multimodal attachments",
};

export const STAKES_CATEGORY_LABELS: Readonly<Record<StakesCategory, string>> = {
  medical: "Medical",
  safety: "Life Safety",
  legal: "Legal / Compliance",
  financial: "Financial",
  security: "Security",
  irreversible: "Irreversible Ops",
};

const REASONING_DESCRIPTOR_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "reasoning",
  "effort",
  "variant",
  "thinking",
  "thinkingLevel",
]);

const QUICK_CANDIDATES: readonly string[] = [
  "none",
  "off",
  "disabled",
  "minimal",
  "min",
  "fast",
  "quick",
  "low",
  "lite",
  "default",
  "medium",
];

const THINK_CANDIDATES: readonly string[] = [
  "medium",
  "med",
  "balanced",
  "standard",
  "normal",
  "default",
  "auto",
  "thinking",
  "high",
  "low",
];

const DEEP_CANDIDATES: readonly string[] = [
  "ultra",
  "ultrathink",
  "max",
  "extreme",
  "xhigh",
  "extra_high",
  "extra-high",
  "extra high",
  "very_high",
  "very-high",
  "high",
  "deep",
  "thinking",
  "medium",
  "default",
];

const QUICK_TOKENS: ReadonlySet<string> = new Set([
  "none",
  "off",
  "disabled",
  "minimal",
  "min",
  "fast",
  "quick",
  "low",
  "lite",
]);

const THINK_TOKENS: ReadonlySet<string> = new Set([
  "medium",
  "med",
  "balanced",
  "standard",
  "normal",
  "default",
  "auto",
  "thinking",
]);

const DEEP_TOKENS: ReadonlySet<string> = new Set([
  "high",
  "xhigh",
  "extra_high",
  "extra-high",
  "extra high",
  "very_high",
  "very-high",
  "max",
  "extreme",
  "ultra",
  "ultrathink",
  "deep",
]);

function normalizeEffortToken(value: string): string {
  return value.trim().toLowerCase();
}

export function findReasoningEffortDescriptor(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): Extract<ProviderOptionDescriptor, { type: "select" }> | null {
  for (const descriptor of descriptors) {
    if (
      descriptor.type === "select" &&
      REASONING_DESCRIPTOR_IDS.has(descriptor.id) &&
      descriptor.options.length > 0
    ) {
      return descriptor;
    }
  }
  return null;
}

export function mapEffortPresetToProviderEffort(
  preset: EffortPreset,
  availableEfforts: ReadonlyArray<string>,
): string | null {
  const cleaned: string[] = [];
  const lookup = new Map<string, string>();
  for (const raw of availableEfforts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizeEffortToken(trimmed);
    if (!lookup.has(key)) {
      lookup.set(key, trimmed);
      cleaned.push(trimmed);
    }
  }

  if (cleaned.length === 0) return null;
  if (cleaned.length === 1) return cleaned[0] ?? null;

  const candidates =
    preset === "QUICK" ? QUICK_CANDIDATES : preset === "THINK" ? THINK_CANDIDATES : DEEP_CANDIDATES;
  for (const candidate of candidates) {
    const matched = lookup.get(candidate);
    if (matched !== undefined) return matched;
  }

  if (preset === "QUICK") return cleaned[0] ?? null;
  if (preset === "DEEP") return cleaned[cleaned.length - 1] ?? null;
  return cleaned[Math.floor(cleaned.length / 2)] ?? null;
}

export function inferEffortPresetFromProviderEffort(
  effort: string | null | undefined,
  availableEfforts?: ReadonlyArray<string>,
): EffortPreset | null {
  if (typeof effort !== "string") return null;
  const normalized = normalizeEffortToken(effort);
  if (!normalized) return null;

  if (availableEfforts && availableEfforts.length > 0) {
    for (const preset of ["DEEP", "QUICK", "THINK"] as const) {
      const mapped = mapEffortPresetToProviderEffort(preset, availableEfforts);
      if (mapped !== null && normalizeEffortToken(mapped) === normalized) {
        return preset;
      }
    }
  }

  if (QUICK_TOKENS.has(normalized)) return "QUICK";
  if (THINK_TOKENS.has(normalized)) return "THINK";
  if (DEEP_TOKENS.has(normalized)) return "DEEP";
  return null;
}

export type QuickRunLane = "quick" | "code" | "deep";
export type QuickRunRecipeId = "review-pr" | "triage-bug" | "design-feature" | "private-local";

export interface QuickRunRecipe {
  readonly id: QuickRunRecipeId;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  readonly suggestedLane: QuickRunLane;
  readonly suggestedEffort: EffortPreset;
  readonly localOnly?: boolean;
}

export const QUICK_RUN_RECIPES: readonly QuickRunRecipe[] = [
  {
    id: "review-pr",
    title: "Review open PRs / diff",
    description: "Inspect changes, catch regressions, and verify edge cases.",
    prompt:
      "Review the current git diff or open PR in this repository. Summarize key changes, call out correctness, security, or performance risks, and propose concrete fixes.",
    suggestedLane: "code",
    suggestedEffort: "THINK",
  },
  {
    id: "triage-bug",
    title: "Triage & fix a bug",
    description: "Isolate root cause, patch cleanly, and lock in a regression test.",
    prompt:
      "Help me triage and fix a bug in this codebase. Inspect the failure, isolate the root cause, implement a minimal fix, and add a focused regression test.",
    suggestedLane: "code",
    suggestedEffort: "THINK",
  },
  {
    id: "design-feature",
    title: "Design & build a feature",
    description: "Plan architecture tradeoffs, then implement end-to-end with tests.",
    prompt:
      "Let's design and build a new feature. First inspect the relevant architecture and conventions in this repo, propose a concise plan with tradeoffs, and then implement it with tests.",
    suggestedLane: "deep",
    suggestedEffort: "DEEP",
  },
  {
    id: "private-local",
    title: "Private local chat",
    description: "Private local-network model — zero cloud model inference.",
    prompt: "Using a private local model, help me work through ",
    suggestedLane: "quick",
    suggestedEffort: "QUICK",
    localOnly: true,
  },
] as const;

export interface LocalQuickRunInferenceServerRef {
  readonly enabled: boolean;
  readonly baseUrl: string;
}

export interface LocalQuickRunProviderCandidate<TInstanceId extends string = string> {
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly instanceId: TInstanceId;
  readonly snapshot: {
    readonly inference?: ProviderInstanceInference | undefined;
    readonly inferenceServerId?: string | undefined;
    readonly inferenceServer?: LocalQuickRunInferenceServerRef | undefined;
  };
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly isDefault?: boolean | undefined;
  }>;
}

export interface LocalQuickRunTarget<TInstanceId extends string = string> {
  readonly instanceId: TInstanceId;
  readonly model: string;
}

export interface LocalQuickRunResolutionOptions<TInstanceId extends string = string> {
  readonly inferenceServersById?:
    | Readonly<Record<string, LocalQuickRunInferenceServerRef>>
    | undefined;
  readonly selectableTargets?: ReadonlyArray<LocalQuickRunTarget<TInstanceId>> | undefined;
}

/**
 * Resolves an enabled, available on-device inference provider + model for
 * `localOnly` Quick Runs using the canonical `isLocalProviderInstance` rule
 * (explicit `inference: "cloud"` always wins; unmarked server links count only
 * on private networks). Returns `null` when no verified local selectable model
 * exists so a local-only Quick Run can never silently route to the cloud (F-04).
 */
export function resolveLocalQuickRunTarget<TInstanceId extends string>(
  entries: ReadonlyArray<LocalQuickRunProviderCandidate<TInstanceId>>,
  options?: LocalQuickRunResolutionOptions<TInstanceId>,
): LocalQuickRunTarget<TInstanceId> | null {
  const selectableSet =
    options?.selectableTargets !== undefined
      ? new Set(
          options.selectableTargets.map((target) => `${target.instanceId}\u0000${target.model}`),
        )
      : null;

  for (const entry of entries) {
    if (!entry.enabled || !entry.isAvailable || entry.models.length === 0) {
      continue;
    }

    const serverId = entry.snapshot.inferenceServerId;
    const serversById =
      serverId !== undefined && entry.snapshot.inferenceServer !== undefined
        ? {
            ...options?.inferenceServersById,
            [serverId]: entry.snapshot.inferenceServer,
          }
        : options?.inferenceServersById;

    const isLocal = isLocalProviderInstance(
      {
        ...(entry.snapshot.inference !== undefined ? { inference: entry.snapshot.inference } : {}),
        ...(serverId !== undefined ? { inferenceServerId: serverId as never } : {}),
      },
      serversById,
    );
    if (!isLocal) {
      continue;
    }

    const candidateModels =
      selectableSet === null
        ? entry.models
        : entry.models.filter((candidate) =>
            selectableSet.has(`${entry.instanceId}\u0000${candidate.slug}`),
          );
    if (candidateModels.length === 0) {
      continue;
    }

    const localModel =
      candidateModels.find((candidate) => candidate.isDefault)?.slug ??
      candidateModels[0]?.slug ??
      null;
    if (!localModel) {
      continue;
    }

    return {
      instanceId: entry.instanceId,
      model: localModel,
    };
  }

  return null;
}

export type QuickRunEvaluation<TInstanceId extends string = string> =
  | {
      readonly kind: "apply";
      readonly recipe: QuickRunRecipe;
      readonly localTarget: LocalQuickRunTarget<TInstanceId> | null;
    }
  | {
      readonly kind: "blocked-no-local";
      readonly recipe: QuickRunRecipe;
      readonly title: string;
      readonly message: string;
    };

/**
 * Evaluates activating a Quick Run recipe, enforcing zero-cloud-egress (F-04) when
 * `recipe.localOnly` is set.
 */
export function evaluateQuickRunSelection<TInstanceId extends string>(
  recipe: QuickRunRecipe,
  entries: ReadonlyArray<LocalQuickRunProviderCandidate<TInstanceId>>,
  hasTelemetryLocalModel = false,
  options?: LocalQuickRunResolutionOptions<TInstanceId>,
): QuickRunEvaluation<TInstanceId> {
  const localTarget = resolveLocalQuickRunTarget(entries, options);
  if (recipe.localOnly && localTarget === null) {
    return {
      kind: "blocked-no-local",
      recipe,
      title: "Private local chat requires a local model",
      message: hasTelemetryLocalModel
        ? "A local inference server is detected, but its provider entry is disabled, unavailable, or not selectable on this computer. Enable it in Local Compute settings before running Private local chat so nothing is sent to a cloud model."
        : "No local inference server (such as Ollama or LM Studio on a private network) is linked on this computer. Link a local model server first so Private local chat never falls back to cloud model inference.",
    };
  }
  return {
    kind: "apply",
    recipe,
    localTarget,
  };
}

export function deriveAvailableLocalModelsFromServers(
  servers: ReadonlyArray<InferenceServerSnapshot>,
): ReadonlyArray<AvailableLocalModel> {
  return servers
    .filter(
      (server) =>
        server.enabled && server.status === "ready" && isPrivateNetworkAddress(server.baseUrl),
    )
    .flatMap((server) =>
      server.models.map((model) => ({
        serverId: server.id,
        serverName: server.displayName,
        baseUrl: server.baseUrl,
        ...(server.engine !== undefined ? { engine: server.engine } : {}),
        modelId: model.id,
        ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
        ...(model.quantization !== undefined ? { quantization: model.quantization } : {}),
        ...(model.capabilities?.image !== undefined
          ? { vision: model.capabilities.image.supported }
          : {}),
      })),
    );
}

/**
 * Picks the primary loaded model using Hermes-safe shallow sort (`.sort()`, never `.toSorted()`).
 */
export function pickPrimaryLoadedModel(
  loadedModels: ReadonlyArray<LoadedLocalModel>,
): LoadedLocalModel | null {
  if (loadedModels.length === 0) return null;
  const ranked = [...loadedModels].sort(
    (a, b) => (b.sizeVramBytes ?? b.sizeBytes ?? 0) - (a.sizeVramBytes ?? a.sizeBytes ?? 0),
  );
  return ranked[0] ?? null;
}

/**
 * Hermes-safe Stage-1 local JEV route preview classifier used when offline or previewing edits.
 */
export function previewJevRouteLocally(
  prompt: string,
  policy: TaskRoutingPolicy,
  availableModels: ReadonlyArray<AvailableLocalModel>,
  usedRamGb: number,
  tokensPerSecond: number | null,
  hasImageAttachments = false,
  meta?: {
    readonly receiptId?: string;
    readonly timestamp?: string;
    readonly latencyMs?: number;
  },
): RoutingReceipt {
  const text = prompt.trim();
  const lower = text.toLowerCase();

  // One pattern set for server, web and phone: a private copy here would drift from the server.
  const categories = lexicalStakes(text);
  const stakesTriggered = policy.stakesGuardEnabled && categories.length > 0;

  let lane: TaskLane = "quick";
  let tier: RoutingReceipt["tier"] = "fast";
  let confidence = 0.84;

  if (hasImageAttachments) {
    lane = "vision";
    tier = stakesTriggered ? "frontier" : "balanced";
    confidence = 1;
  } else if (stakesTriggered) {
    lane = "deep";
    tier = "frontier";
    confidence = 0.96;
  } else if (
    /\b(proofs?|formal|distributed consensus|multi[- ]agent|novel architecture|systems? architecture|soundness)\b/i.test(
      lower,
    )
  ) {
    lane = "deep";
    tier = "frontier";
    confidence = 0.91;
  } else if (
    /\b(refactor|debug|typescript|javascript|python|rust|diff|implement|code|function|component|schema|api design|fix|bug)\b/i.test(
      lower,
    )
  ) {
    lane = "code";
    tier = "balanced";
    confidence = 0.89;
  } else if (/^(hey|hi|hello|yo|thanks|thank you|ok|okay|gm)[\s!.?]*$/i.test(text)) {
    lane = "quick";
    tier = "nano";
    confidence = 0.94;
  }

  const configured = policy.laneModels[lane];
  const pickAuto = (): AvailableLocalModel | undefined => {
    if (configured !== undefined) {
      const exact = availableModels.find(
        (m) => m.serverId === configured.serverId && m.modelId === configured.modelId,
      );
      if (exact) return exact;
    }
    if (lane === "vision") {
      return (
        availableModels.find((m) => m.vision === true) ??
        availableModels.find((m) => /(vl|vision|gemma4|gemma3|llava)/i.test(m.modelId)) ??
        availableModels[0]
      );
    }
    if (lane === "code") {
      return (
        availableModels.find((m) => /(coder|codestral|devstral|code)/i.test(m.modelId)) ??
        availableModels[0]
      );
    }
    if (lane === "deep") {
      // Hermes-safe copy + .sort(), never .toSorted().
      return (
        [...availableModels].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))[0] ??
        availableModels[0]
      );
    }
    // Hermes-safe copy + .sort(), never .toSorted().
    return (
      [...availableModels].sort(
        (a, b) =>
          (a.sizeBytes ?? Number.MAX_SAFE_INTEGER) - (b.sizeBytes ?? Number.MAX_SAFE_INTEGER),
      )[0] ?? availableModels[0]
    );
  };

  const chosen = pickAuto();
  const isLocal = chosen !== undefined;
  const selectedModel = chosen?.modelId ?? policy.frontierFallbackModel?.modelId ?? "unassigned";
  const selectedEndpoint =
    chosen?.baseUrl ??
    (policy.frontierFallbackModel
      ? `cloud://${policy.frontierFallbackModel.provider}`
      : "local://unconfigured");

  return {
    receiptId: meta?.receiptId ?? "jev_ui_preview",
    timestamp: meta?.timestamp ?? "1970-01-01T00:00:00.000Z",
    requestedMode: policy.mode,
    decidedLane: lane,
    tier,
    selectedModel,
    selectedEndpoint,
    ...(chosen ? { selectedServerId: chosen.serverId } : {}),
    isLocal,
    reason: stakesTriggered
      ? `Stakes guard triggered (${categories.join(", ")}); enforced deep lane.`
      : `Classified as ${tier} (${lane} lane, ${Math.round(confidence * 100)}% confidence) · ${
          configured ? `Configured ${lane} lane model` : `Auto-matched local model for ${lane} lane`
        }.`,
    confidence,
    stakesTriggered,
    stakesCategories: categories,
    scorerMode: policy.mode === "manual" ? "manual-override" : "heuristic",
    latencyMs: meta?.latencyMs ?? 0.5,
    ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
    unifiedRamGb: usedRamGb,
  };
}

export function mergeTaskRoutingPolicyPatch(
  current: TaskRoutingPolicy,
  patch: TaskRoutingPolicyPatch,
): TaskRoutingPolicy {
  const pickLane = (lane: TaskLane) => {
    const incoming = patch.laneModels?.[lane];
    if (incoming === null) return undefined;
    if (incoming !== undefined) return incoming;
    return current.laneModels[lane];
  };
  const quick = pickLane("quick");
  const code = pickLane("code");
  const deep = pickLane("deep");
  const vision = pickLane("vision");
  const laneModels: TaskRoutingLaneModels = {
    ...(quick !== undefined ? { quick } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(deep !== undefined ? { deep } : {}),
    ...(vision !== undefined ? { vision } : {}),
  };
  const fallback =
    patch.frontierFallbackModel === null
      ? undefined
      : (patch.frontierFallbackModel ?? current.frontierFallbackModel);

  return {
    enabled: patch.enabled ?? current.enabled,
    mode: patch.mode ?? current.mode,
    useLocalLogprobScorer: patch.useLocalLogprobScorer ?? current.useLocalLogprobScorer,
    stakesGuardEnabled: patch.stakesGuardEnabled ?? current.stakesGuardEnabled,
    laneModels,
    ...(fallback !== undefined ? { frontierFallbackModel: fallback } : {}),
    confidenceBumpThreshold: patch.confidenceBumpThreshold ?? current.confidenceBumpThreshold,
  };
}

export function buildEmptyLocalComputeTelemetrySnapshot(input?: {
  readonly policy?: TaskRoutingPolicy;
  readonly availableModels?: ReadonlyArray<AvailableLocalModel>;
  readonly totalGb?: number;
  readonly usedGb?: number;
  readonly availableGb?: number;
  readonly unifiedMemory?: boolean;
  readonly chip?: string;
  readonly tokensPerSecond?: number | null;
  readonly capturedAt?: string;
}): LocalComputeTelemetrySnapshot {
  const availableModels = input?.availableModels ?? [];
  const totalGb = input?.totalGb ?? 0;
  const usedGb = input?.usedGb ?? 0;
  const availableGb = input?.availableGb ?? Math.max(0, totalGb - usedGb);
  const firstModel = availableModels[0];
  return {
    capturedAt: input?.capturedAt ?? "1970-01-01T00:00:00.000Z",
    engine: firstModel?.engine ?? "ollama",
    isLocal: availableModels.length > 0,
    memory: {
      totalGb,
      usedGb,
      availableGb,
      unifiedMemory: input?.unifiedMemory ?? true,
      ...(input?.chip !== undefined ? { chip: input.chip } : {}),
    },
    loadedModels: [],
    availableModels,
    activeModel: firstModel
      ? {
          serverId: firstModel.serverId,
          modelId: firstModel.modelId,
          endpoint: firstModel.baseUrl,
          ...(firstModel.engine !== undefined ? { engine: firstModel.engine } : {}),
        }
      : null,
    tokensPerSecond: input?.tokensPerSecond ?? null,
    policy: input?.policy ?? DEFAULT_TASK_ROUTING_POLICY,
    latestReceipt: null,
  };
}

export function formatRamGb(gb: number): string {
  if (!Number.isFinite(gb) || gb <= 0) return "0 GB";
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

export function formatBenchmarkSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return "—";
  }
  const gb = sizeBytes / GIB;
  return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
}

export function formatBenchmarkTtft(ttftMs: number | null): string {
  if (ttftMs === null || !Number.isFinite(ttftMs)) return "—";
  return `${Math.round(ttftMs)} ms`;
}

export function formatBenchmarkSpeed(tokensPerSecond: number | null): string {
  if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond)) return "—";
  return `${tokensPerSecond.toFixed(1)} tok/s`;
}

export function recommendedLanesForBenchmarkEntry(
  entry: LocalModelBenchmarkEntry,
  laneModels: TaskRoutingLaneModels,
): ReadonlyArray<TaskLane> {
  if (entry.status !== "ok") return [];
  const matched = TASK_LANES.filter((lane) => {
    const assigned = laneModels[lane];
    return (
      assigned !== undefined &&
      assigned.serverId === entry.serverId &&
      assigned.modelId === entry.modelId
    );
  });
  if (matched.length > 0) return matched;
  return entry.recommendedLane !== null ? [entry.recommendedLane] : [];
}

export function buildAutoTunePolicyPatch(
  laneModels: TaskRoutingLaneModels,
): TaskRoutingPolicyPatch {
  return {
    enabled: true,
    mode: "auto-jev",
    laneModels: {
      ...(laneModels.quick ? { quick: laneModels.quick } : {}),
      ...(laneModels.code ? { code: laneModels.code } : {}),
      ...(laneModels.deep ? { deep: laneModels.deep } : {}),
      ...(laneModels.vision ? { vision: laneModels.vision } : {}),
    },
  };
}

export function mapMorningBriefLaneToEffort(lane: TaskLane): EffortPreset {
  switch (lane) {
    case "quick":
      return "QUICK";
    case "deep":
      return "DEEP";
    case "code":
    case "vision":
      return "THINK";
  }
}

export function formatMorningBriefRunHourLabel(hour: number): string {
  const normalized = ((Math.trunc(hour) % 24) + 24) % 24;
  if (normalized === 0) return "12 AM";
  if (normalized < 12) return `${normalized} AM`;
  if (normalized === 12) return "12 PM";
  return `${normalized - 12} PM`;
}

export function resolveMorningBriefFallbackReason(brief: MorningBriefSnapshot): string | null {
  if (brief.mode !== "deterministic-offline") return null;
  const raw = brief.fallbackReason;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function mergeMorningBriefPolicyPatch(
  current: MorningBriefSchedulePolicy,
  patch: MorningBriefSchedulePolicyPatch,
): MorningBriefSchedulePolicy {
  return {
    enabled: patch.enabled ?? current.enabled,
    runHourLocal: patch.runHourLocal ?? current.runHourLocal,
    maxProjects: patch.maxProjects ?? current.maxProjects,
    localOnly: true,
    autoUnloadAfterRun: patch.autoUnloadAfterRun ?? current.autoUnloadAfterRun,
  };
}
