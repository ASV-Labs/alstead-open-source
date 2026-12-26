import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_MORNING_BRIEF_POLICY,
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  ProjectId,
  type AvailableLocalModel,
  type InferenceServerSnapshot,
  type LoadedLocalModel,
  type ProviderOptionDescriptor,
} from "@alstead/contracts";

import {
  buildAutoTunePolicyPatch,
  deriveAvailableLocalModelsFromServers,
  evaluateQuickRunSelection,
  findReasoningEffortDescriptor,
  formatMorningBriefRunHourLabel,
  inferEffortPresetFromProviderEffort,
  mapEffortPresetToProviderEffort,
  mapMorningBriefLaneToEffort,
  mergeMorningBriefPolicyPatch,
  mergeTaskRoutingPolicyPatch,
  pickPrimaryLoadedModel,
  previewJevRouteLocally,
  QUICK_RUN_RECIPES,
  recommendedLanesForBenchmarkEntry,
  resolveLocalQuickRunTarget,
  resolveMorningBriefFallbackReason,
} from "./taskRouting.ts";

describe("effort preset mapping", () => {
  it("finds a known reasoning effort select descriptor", () => {
    const descriptors: ProviderOptionDescriptor[] = [
      { id: "fastMode", label: "Fast mode", type: "boolean", currentValue: false },
      {
        id: "reasoningEffort",
        label: "Reasoning effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
        ],
      },
    ];
    expect(findReasoningEffortDescriptor(descriptors)?.id).toBe("reasoningEffort");
  });

  it("maps QUICK, THINK, DEEP cleanly and infers active preset", () => {
    const options = ["low", "medium", "high", "max"];
    expect(mapEffortPresetToProviderEffort("QUICK", options)).toBe("low");
    expect(mapEffortPresetToProviderEffort("THINK", options)).toBe("medium");
    expect(mapEffortPresetToProviderEffort("DEEP", options)).toBe("max");
    expect(inferEffortPresetFromProviderEffort("low", options)).toBe("QUICK");
    expect(inferEffortPresetFromProviderEffort("medium", options)).toBe("THINK");
    expect(inferEffortPresetFromProviderEffort("max", options)).toBe("DEEP");
    expect(inferEffortPresetFromProviderEffort("ultrathink")).toBe("DEEP");
  });
});

describe("Quick Runs and F-04 zero-cloud-egress enforcement", () => {
  it("blocks private-local recipe when only cloud providers exist", () => {
    const privateRecipe = QUICK_RUN_RECIPES.find((item) => item.localOnly);
    expect(privateRecipe).toBeDefined();

    const evaluated = evaluateQuickRunSelection(
      privateRecipe!,
      [
        {
          enabled: true,
          isAvailable: true,
          instanceId: "claude",
          snapshot: {},
          models: [{ slug: "claude-sonnet-4-6", isDefault: true }],
        },
      ],
      false,
    );

    expect(evaluated.kind).toBe("blocked-no-local");
  });

  it("allows private-local recipe and picks local target when enabled private-network local provider exists", () => {
    const privateRecipe = QUICK_RUN_RECIPES.find((item) => item.localOnly)!;
    const inferenceServersById = {
      ollama: { enabled: true, baseUrl: "http://127.0.0.1:11434/v1" },
    };
    const candidates = [
      {
        enabled: true,
        isAvailable: true,
        instanceId: "claude",
        snapshot: {},
        models: [{ slug: "claude-sonnet-4-6", isDefault: true }],
      },
      {
        enabled: true,
        isAvailable: true,
        instanceId: "inference:ollama",
        snapshot: { inferenceServerId: "ollama" },
        models: [{ slug: "qwen3:8b", isDefault: true }],
      },
    ];

    expect(resolveLocalQuickRunTarget(candidates, { inferenceServersById })).toEqual({
      instanceId: "inference:ollama",
      model: "qwen3:8b",
    });

    const evaluated = evaluateQuickRunSelection(privateRecipe, candidates, true, {
      inferenceServersById,
      selectableTargets: [{ instanceId: "inference:ollama", model: "qwen3:8b" }],
    });
    expect(evaluated.kind).toBe("apply");
    if (evaluated.kind === "apply") {
      expect(evaluated.localTarget).toEqual({
        instanceId: "inference:ollama",
        model: "qwen3:8b",
      });
    }
  });

  it("blocks cloud-marked and public-host OpenAI-compatible inference servers (F-04 P0-3)", () => {
    const privateRecipe = QUICK_RUN_RECIPES.find((item) => item.localOnly)!;
    const inferenceServersById = {
      "local-ollama": { enabled: true, baseUrl: "http://127.0.0.1:11434/v1" },
      "public-gateway": { enabled: true, baseUrl: "https://api.together.xyz/v1" },
    };

    // 1. User explicitly marked provider as "cloud" even though linked to localhost server
    const cloudMarked = evaluateQuickRunSelection(
      privateRecipe,
      [
        {
          enabled: true,
          isAvailable: true,
          instanceId: "inference:cloud-marked",
          snapshot: { inference: "cloud", inferenceServerId: "local-ollama" },
          models: [{ slug: "qwen3:8b", isDefault: true }],
        },
      ],
      true,
      { inferenceServersById },
    );
    expect(cloudMarked.kind).toBe("blocked-no-local");

    // 2. Unmarked provider linked to a public internet host (cloud gateway)
    const publicGateway = evaluateQuickRunSelection(
      privateRecipe,
      [
        {
          enabled: true,
          isAvailable: true,
          instanceId: "inference:public-gateway",
          snapshot: { inferenceServerId: "public-gateway" },
          models: [{ slug: "llama3.3:70b", isDefault: true }],
        },
      ],
      false,
      { inferenceServersById },
    );
    expect(publicGateway.kind).toBe("blocked-no-local");

    // 3. Local model exists on provider but is NOT in the selectable model picker (P1-1)
    const missingFromPicker = evaluateQuickRunSelection(
      privateRecipe,
      [
        {
          enabled: true,
          isAvailable: true,
          instanceId: "inference:ollama",
          snapshot: { inferenceServerId: "local-ollama" },
          models: [{ slug: "qwen3:8b", isDefault: true }],
        },
      ],
      true,
      {
        inferenceServersById,
        selectableTargets: [{ instanceId: "claude", model: "claude-sonnet-4-6" }],
      },
    );
    expect(missingFromPicker.kind).toBe("blocked-no-local");

    // 4. deriveAvailableLocalModelsFromServers ignores public internet gateways
    const derived = deriveAvailableLocalModelsFromServers([
      {
        id: InferenceServerId.make("public-gw"),
        displayName: "Public Gateway",
        baseUrl: "https://openrouter.ai/api/v1",
        enabled: true,
        status: "ready",
        models: [{ id: "deepseek-r1" }],
        checkedAt: "2026-12-14T00:00:00.000Z",
      } as InferenceServerSnapshot,
      {
        id: InferenceServerId.make("lan-ollama"),
        displayName: "Studio M4 Max",
        baseUrl: "http://192.168.1.42:11434/v1",
        enabled: true,
        status: "ready",
        models: [{ id: "qwen3-coder:30b" }],
        checkedAt: "2026-12-14T00:00:00.000Z",
      } as InferenceServerSnapshot,
    ]);
    expect(derived.map((m) => m.modelId)).toEqual(["qwen3-coder:30b"]);
  });
});

describe("Hermes-safe JEV preview, stakes guard & loaded model helpers", () => {
  const serverId = InferenceServerId.make("ollama-local");
  const models: AvailableLocalModel[] = [
    {
      serverId,
      serverName: "Mac Studio",
      baseUrl: "http://127.0.0.1:11434/v1",
      modelId: "qwen3:4b",
      sizeBytes: 3 * 1024 ** 3,
    },
    {
      serverId,
      serverName: "Mac Studio",
      baseUrl: "http://127.0.0.1:11434/v1",
      modelId: "qwen2.5-coder:32b",
      sizeBytes: 20 * 1024 ** 3,
    },
    {
      serverId,
      serverName: "Mac Studio",
      baseUrl: "http://127.0.0.1:11434/v1",
      modelId: "llama3.3:70b",
      sizeBytes: 42 * 1024 ** 3,
    },
  ];

  it("routes coding prompts to code lane and greetings to nano quick lane", () => {
    const greeting = previewJevRouteLocally(
      "hey thanks!",
      DEFAULT_TASK_ROUTING_POLICY,
      models,
      12,
      58,
    );
    expect(greeting.decidedLane).toBe("quick");
    expect(greeting.selectedModel).toBe("qwen3:4b");
    expect(greeting.stakesTriggered).toBe(false);

    const code = previewJevRouteLocally(
      "refactor this TypeScript function to eliminate a race condition",
      DEFAULT_TASK_ROUTING_POLICY,
      models,
      12,
      44,
    );
    expect(code.decidedLane).toBe("code");
    expect(code.selectedModel).toBe("qwen2.5-coder:32b");
  });

  it("enforces never-under-route floor across all 6 Stakes Guard categories", () => {
    const prompts = [
      "check pediatric mg/kg insulin dosage for safety",
      "verify evacuation procedure for life-safety spillway gate",
      "review HIPAA compliance violation subpoena obligations",
      "prepare wire transfer and SEC filings for $5M round",
      "rotate leaked secret keys after CVE-2026 data breach",
      "drop table production database with rm -rf",
    ];
    for (const prompt of prompts) {
      const receipt = previewJevRouteLocally(prompt, DEFAULT_TASK_ROUTING_POLICY, models, 36, 32);
      expect(receipt.stakesTriggered).toBe(true);
      expect(receipt.decidedLane).toBe("deep");
      expect(receipt.tier).toBe("frontier");
      expect(receipt.selectedModel).toBe("llama3.3:70b");
    }
  });

  it("picks primary loaded model by VRAM footprint without mutating input array", () => {
    const loaded: LoadedLocalModel[] = [
      { serverId, modelId: "qwen3:4b", sizeVramBytes: 3 * 1024 ** 3 },
      { serverId, modelId: "qwen2.5-coder:32b", sizeVramBytes: 22 * 1024 ** 3 },
    ];
    const primary = pickPrimaryLoadedModel(loaded);
    expect(primary?.modelId).toBe("qwen2.5-coder:32b");
    expect(loaded[0]?.modelId).toBe("qwen3:4b");
  });

  it("merges routing policy patches and builds auto-tune lane patches", () => {
    const merged = mergeTaskRoutingPolicyPatch(DEFAULT_TASK_ROUTING_POLICY, {
      mode: "manual",
      laneModels: { code: { serverId, modelId: "qwen2.5-coder:32b" } },
    });
    expect(merged.mode).toBe("manual");
    expect(merged.laneModels.code?.modelId).toBe("qwen2.5-coder:32b");

    const tunePatch = buildAutoTunePolicyPatch({
      quick: { serverId, modelId: "qwen3:4b" },
      code: { serverId, modelId: "qwen2.5-coder:32b" },
    });
    expect(tunePatch.enabled).toBe(true);
    expect(tunePatch.mode).toBe("auto-jev");
    expect(tunePatch.laneModels?.quick?.modelId).toBe("qwen3:4b");
  });

  it("resolves benchmark lane matches cleanly", () => {
    const lanes = recommendedLanesForBenchmarkEntry(
      {
        serverId,
        serverName: "Mac Studio",
        modelId: "qwen2.5-coder:32b",
        status: "ok",
        ttftMs: 180,
        tokensPerSecond: 41.2,
        totalMs: 920,
        outputTokens: 30,
        recommendedLane: "code",
        unloadedAfterRun: true,
      },
      { code: { serverId, modelId: "qwen2.5-coder:32b" } },
    );
    expect(lanes).toEqual(["code"]);
  });
});

describe("Morning Brief helpers", () => {
  it("maps lanes to effort presets and formats hours", () => {
    expect(mapMorningBriefLaneToEffort("quick")).toBe("QUICK");
    expect(mapMorningBriefLaneToEffort("code")).toBe("THINK");
    expect(mapMorningBriefLaneToEffort("vision")).toBe("THINK");
    expect(mapMorningBriefLaneToEffort("deep")).toBe("DEEP");
    expect(formatMorningBriefRunHourLabel(0)).toBe("12 AM");
    expect(formatMorningBriefRunHourLabel(6)).toBe("6 AM");
    expect(formatMorningBriefRunHourLabel(12)).toBe("12 PM");
    expect(formatMorningBriefRunHourLabel(18)).toBe("6 PM");
  });

  it("enforces localOnly=true when merging Morning Brief schedule policy", () => {
    const updated = mergeMorningBriefPolicyPatch(DEFAULT_MORNING_BRIEF_POLICY, {
      enabled: false,
      runHourLocal: 7,
      localOnly: true,
    });
    expect(updated.localOnly).toBe(true);
    expect(updated.runHourLocal).toBe(7);
  });

  it("extracts trimmed fallbackReason only for deterministic-offline mode", () => {
    expect(
      resolveMorningBriefFallbackReason({
        briefId: "b1",
        generatedAt: "2026-12-12T06:00:00.000Z",
        dismissedAt: null,
        mode: "deterministic-offline",
        modelUsed: null,
        engine: null,
        costUsd: 0,
        headline: "Offline brief",
        summary: "Summary",
        projects: [
          {
            projectId: ProjectId.make("p1"),
            projectName: "Repo",
            cwd: "/tmp/repo",
            branch: "main",
            commitsLast24h: 2,
            dirtyFileCount: 1,
            recentSubjects: ["fix: bug"],
            openBoardCards: 1,
          },
        ],
        actions: [],
        durationMs: 12,
        unloadedAfterRun: false,
        fallbackReason: "  Ollama offline at 06:00  ",
      }),
    ).toBe("Ollama offline at 06:00");
  });
});

export type { InferenceServerSnapshot };
