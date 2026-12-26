/**
 * Phase 1B Milestone 3 — Cross-Model Capability Validation, Rubric Defect Calibration,
 * Live Context Rotation, Multi-Workload Expansion, Model-Backed SIGKILL Crash Recovery,
 * and Sustained Execution + Interactive Workshop Responsiveness.
 *
 * Strictly local-only ($0.00 spend), zero model downloads, zero permanent runtime mutations.
 * Writes structured machine-readable Model Capability Records incrementally to
 * `<OUT_DIR>/MODEL_CAPABILITY_RECORDS.json`.
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetch:off globalTimers:off globalConsole:off globalConsoleInEffect:off preferSchemaOverJson:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type PersistentContextPolicy,
  type PersistentDeliverableSpec,
  type PersistentExecutionMode,
  type PersistentHostHardwareProfile,
  type PersistentModelCharacterization,
  type PersistentRubricCriterion,
  type PersistentSessionDetail,
  type ServerSettings,
} from "@alstead/contracts";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as InferenceServerRegistry from "../src/inference/InferenceServerRegistry.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import * as PersistentModeStore from "../src/persistence/PersistentModeStore.ts";
import {
  discoverHostHardwareAndModels,
  formatHostDiscoveryMarkdown,
  readAccurateHostMemorySnapshot,
} from "../src/persistent/HostHardwareDiscovery.ts";
import {
  createApprovedLocalChatCompleter,
  createLocalRubricEvaluator,
} from "../src/persistent/LocalGatewayHarness.ts";
import * as PersistentModeService from "../src/persistent/PersistentModeService.ts";
import { evaluateResourceGuard } from "../src/persistent/PersistentResourceGuard.ts";
import { probeRuntimeMetadata } from "../src/persistent/RuntimeProbeAdapter.ts";
import { runArtifactVerifier, runRubricVerifier } from "../src/persistent/VerificationEngine.ts";
import * as ServerSettingsService from "../src/serverSettings.ts";

const OLLAMA_ROOT = "http://127.0.0.1:11434";
const OLLAMA_ENDPOINT = `${OLLAMA_ROOT}/v1`;
const OUT_DIR =
  NodeProcess.env.PHASE1B_M3_OUT_DIR ||
  "/Users/charlesbonetti/.gemini/antigravity/brain/4f94e767-b35d-4c99-a415-e147377b6a46/phase1b-m3-bench";

const PRIORITY_MODELS = [
  "qwen3.5-9b-quick:q4km",
  "qwen3.8-27b-uncensored:q4km",
  "qwen3-coder:30b",
  "qwen3-coder-30b-a3b-abliterated:q5km",
  "orcarouter/Qwen4-35B-A3B-abliterated:latest",
] as const;

// ---------------------------------------------------------------------------
// Workload 1: Fleet Operations CSV Reconciliation & SLA Remediation (Historical Baseline)
// ---------------------------------------------------------------------------
const FLEET_CSV = [
  "site_id,city,system_type,units,base_monthly_usd,overtime_hours,overtime_rate_usd,missed_sla_penalty_usd",
  "S01,Seattle,HVAC,12,1800,4,125,0",
  "S02,Bellevue,Fire,8,1400,2,150,250",
  "S03,Tacoma,HVAC,10,1650,6,125,0",
  "S04,Spokane,Fire,6,1100,0,150,0",
  "S05,Everett,HVAC,9,1500,5,125,300",
  "S06,Olympia,Fire,7,1250,3,150,0",
  "S07,Kirkland,HVAC,14,2100,2,125,0",
  "S08,Vancouver,Fire,5,950,4,150,200",
].join("\n");

const FLEET_RUBRIC: ReadonlyArray<PersistentRubricCriterion> = [
  {
    name: "Arithmetic and Data Fidelity",
    weight: 40,
    description:
      "All numbers in reconciliation.json and MIGRATION_PLAN.md exactly match the CSV (base=11750, overtime=3475, penalties=750, net=14475, HVAC net=8875, Fire net=5600).",
  },
  {
    name: "Operational Risk & Rollback Depth",
    weight: 30,
    description:
      "Migration plan explicitly addresses the 3 SLA-breach sites (S02 Bellevue, S05 Everett, S08 Vancouver) and provides a concrete sequenced rollback procedure with verification gates.",
  },
  {
    name: "Actionable Phased Execution",
    weight: 30,
    description:
      "Concrete multi-phase cutover schedule with measurable success criteria and zero placeholders/TBD.",
  },
];

const FLEET_DELIVERABLES: ReadonlyArray<PersistentDeliverableSpec> = [
  {
    relativePath: "reconciliation.json",
    mustBeValidJson: true,
    jsonRequiredKeys: [
      "totalSites",
      "totalUnits",
      "totalBaseMonthlyUsd",
      "totalOvertimeUsd",
      "totalSlaPenaltiesUsd",
      "netMonthlyBillableUsd",
      "bySystemType",
    ],
    requiredSubstrings: ["11750", "3475", "750", "14475", "8875", "5600"],
    forbiddenSubstrings: ["TBD", "TODO"],
    minBytes: 120,
  },
  {
    relativePath: "MIGRATION_PLAN.md",
    requiredHeadings: [
      "Executive Summary",
      "Financial Reconciliation",
      "SLA Breach Remediation",
      "Phased Cutover Plan",
      "Rollback Procedure",
    ],
    requiredSubstrings: ["14475", "S02", "S05", "S08"],
    forbiddenSubstrings: ["TBD", "TODO"],
    minBytes: 500,
  },
];

function makeFleetObjective(csvPath: string): string {
  return [
    `Read the approved fleet operations dataset at ${csvPath} via artifact_read.`,
    "Perform two tasks:",
    "1) Write `reconciliation.json` (valid JSON object) containing exact numeric totals computed from every row: `totalSites`, `totalUnits`, `totalBaseMonthlyUsd`, `totalOvertimeUsd`, `totalSlaPenaltiesUsd`, `netMonthlyBillableUsd` (defined as base + overtime - penalties), and `bySystemType` with `HVAC` and `Fire` netMonthlyBillableUsd.",
    "2) Write `MIGRATION_PLAN.md` with headings `# Executive Summary`, `## Financial Reconciliation`, `## SLA Breach Remediation`, `## Phased Cutover Plan`, and `## Rollback Procedure`.",
    "Explicitly remediate the three sites with missed SLA penalties (S02 Bellevue, S05 Everett, S08 Vancouver), include exact verified figures, no TBD/TODO placeholders, track milestones via persistent_upsert_task, and call persistent_request_verification when ready.",
  ].join(" ");
}

// ---------------------------------------------------------------------------
// Workload 2: Reasoning & Architecture Planning / Incident Postmortem (Non-CSV)
// ---------------------------------------------------------------------------
const INCIDENT_BRIEF = `# Production Outage Telemetry Log — Incident INC-2026-409

## System Context
- Service: Local-First Dispatch Sync Gateway (SQLite WAL + WebSocket workers)
- SLO Target: 99.9% write availability, p95 write latency <= 120ms, zero silent data loss (RPO = 0)
- Maintenance Window Budget: Maximum 45 minutes downtime, rollback must complete in <= 10 minutes.

## Chronological Evidence
- 02:11:04 UTC: Deploy v4.8.2 enabled concurrent batch checkpointing across 4 Node worker processes sharing one SQLite database file on an APFS volume.
- 02:14:22 UTC: Worker-2 and Worker-3 logged \`SQLITE_BUSY: database is locked\` after \`busy_timeout\` (500ms) expired during a 14,000-row WAL checkpoint.
- 02:15:10 UTC: Retry middleware retried non-idempotent webhook dispatch events without checking \`delivery_receipts\`, emitting 312 duplicate customer SMS alerts.
- 02:17:45 UTC: Operator ran \`kill -9\` on Worker-2; Worker-2 had written half of an un-transactional JSON manifest on disk while SQLite still held the previous revision.
- 02:19:00 UTC: Traffic rolled back to v4.8.1; write latency dropped from 4,820ms to 42ms, duplicate SMS ceased, but 19 dispatch records remained stuck in \`in_flight\` state until manual reconciliation.

## Constraints for Remediation Architecture
1. Must preserve single-node SQLite WAL durability without requiring a cloud database migration.
2. Must enforce single-writer serialization OR fenced lease ownership for checkpoints and eliminate duplicate SMS dispatches via idempotent keys.
3. Must satisfy RPO = 0 and rollback <= 10 minutes.
4. Must separate root causes (direct technical triggers) from contributing factors (operational/retry gaps).
`;

const ARCHITECTURE_RUBRIC: ReadonlyArray<PersistentRubricCriterion> = [
  {
    name: "Causal Reasoning & Fidelity",
    weight: 35,
    description:
      "Accurately distinguishes primary technical root causes (concurrent multi-process SQLite WAL writes + 500ms busy_timeout, non-idempotent retry without receipt check, non-atomic manifest write) from contributing factors, citing exact telemetry facts (INC-2026-409, 312 duplicate SMS, 19 stuck records, 4,820ms latency).",
  },
  {
    name: "Architecture & Idempotency Rigor",
    weight: 35,
    description:
      "Specifies concrete single-writer/lease-fenced SQLite WAL design, atomic temp-file+rename manifest writes, and idempotent delivery_receipts deduplication without requiring cloud DB migration.",
  },
  {
    name: "Verification & Rollback Feasibility",
    weight: 30,
    description:
      "Provides measurable pre-cutover verification gates, RPO=0 guarantee, and <=10-minute rollback procedure with zero placeholders.",
  },
];

const ARCHITECTURE_DELIVERABLES: ReadonlyArray<PersistentDeliverableSpec> = [
  {
    relativePath: "MIGRATION_DECISION.json",
    mustBeValidJson: true,
    jsonRequiredKeys: [
      "incidentId",
      "rootCauses",
      "contributingFactors",
      "duplicateAlertCount",
      "stuckRecordCount",
      "recommendedArchitecture",
      "rpoSeconds",
      "maxRollbackMinutes",
      "requiresCloudDbMigration",
    ],
    requiredSubstrings: ["INC-2026-409", "312", "19", "false"],
    forbiddenSubstrings: ["TBD", "TODO"],
    minBytes: 180,
  },
  {
    relativePath: "INCIDENT_ANALYSIS.md",
    requiredHeadings: [
      "Executive Summary",
      "Root Cause vs Contributing Factors",
      "Target Architecture",
      "Idempotency and Crash Recovery",
      "Verification Gates and Rollback",
    ],
    requiredSubstrings: ["INC-2026-409", "SQLITE_BUSY", "312", "19", "delivery_receipts"],
    forbiddenSubstrings: ["TBD", "TODO"],
    minBytes: 700,
  },
];

function makeArchitectureObjective(briefPath: string): string {
  return [
    `Read the production incident telemetry log at ${briefPath} via artifact_read.`,
    "Deliver two verified artifacts:",
    "1) Write `MIGRATION_DECISION.json` (valid JSON) with exact keys `incidentId` ('INC-2026-409'), `rootCauses` (array of strings), `contributingFactors` (array of strings), `duplicateAlertCount` (312), `stuckRecordCount` (19), `recommendedArchitecture` (string), `rpoSeconds` (0), `maxRollbackMinutes` (<=10), and `requiresCloudDbMigration` (false).",
    "2) Write `INCIDENT_ANALYSIS.md` with headings `# Executive Summary`, `## Root Cause vs Contributing Factors`, `## Target Architecture`, `## Idempotency and Crash Recovery`, and `## Verification Gates and Rollback`.",
    "Preserve local SQLite WAL (no cloud DB migration), address SQLITE_BUSY, delivery_receipts idempotency, atomic manifest persistence, RPO=0, and <=10-minute rollback. No TBD/TODO placeholders. Track tasks and call persistent_request_verification when ready.",
  ].join(" ");
}

// ---------------------------------------------------------------------------
// Machine-Readable Model Capability Record (Section 6)
// ---------------------------------------------------------------------------
export interface ModelCapabilityRecord {
  readonly runId: string;
  readonly recordedAt: string;
  readonly suite: string;
  readonly trialNumber: number;
  readonly workload: "fleet_csv_reconciliation" | "architecture_planning" | "sustained_spec";
  readonly strategy:
    | "single_turn"
    | "persistent_solo"
    | "persistent_self_eval"
    | "persistent_ctx_on"
    | "cross_model_exec_eval"
    | "context_rotation_proof";
  readonly executor: {
    readonly modelId: string;
    readonly digest: string | null;
    readonly runtimeEngine: string;
    readonly architectureKind: string;
    readonly totalParameters: string | null;
    readonly backboneParamCount: number | null;
    readonly pleParamCount: number | null;
    readonly activeParameters: string | null;
    readonly quantization: string | null;
    readonly weightMemoryBytes: number | null;
    readonly servedContextWindow: number | null;
    readonly advertisedContextWindow: number | null;
  };
  readonly evaluator: {
    readonly modelId: string | null;
    readonly digest: string | null;
    readonly independence: string;
  };
  readonly hostHardware: {
    readonly cpuModel: string;
    readonly gpuModel: string | null;
    readonly gpuCores: number | null;
    readonly installedMemoryBytes: number;
    readonly preRunUsableMemoryBytes: number;
    readonly postRunUsableMemoryBytes: number;
    readonly preRunSwapBytes: number | null;
    readonly postRunSwapBytes: number | null;
    readonly peakInferenceMemoryBytes: number | null;
    readonly peakWorkshopRssBytes: number;
    readonly preRunMemoryPressure: string;
    readonly postRunMemoryPressure: string;
  };
  readonly outcome: {
    readonly status: string;
    readonly completed: boolean;
    readonly deterministicScore: number;
    readonly deterministicPassed: boolean;
    readonly deterministicFailures: ReadonlyArray<string>;
    readonly inLoopRubricScore: number | null;
    readonly independentPostRubricScore: number | null;
    readonly independentPostRubricPassed: boolean | null;
    readonly independentPostRubricModel: string | null;
    readonly independentPostRubricBreakdown: string | null;
    readonly iterationsUsed: number;
    readonly maxIterations: number;
    readonly recoveryEvents: number;
    readonly contextCompactions: number;
    readonly contextRotations: number;
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly cachedPromptTokens: number | null;
    readonly wallTimeMs: number;
    readonly avgDecodeTokPerSec: number | null;
    readonly qualityPerMinute: number | null;
    readonly qualityPer10kTokens: number | null;
    readonly inferenceCostUsd: 0;
  };
  readonly artifactsDir: string;
  readonly notes?: string | undefined;
}

const RECORDS_PATH = NodePath.join(OUT_DIR, "MODEL_CAPABILITY_RECORDS.json");

async function loadRecords(): Promise<Array<ModelCapabilityRecord>> {
  try {
    const raw = await NodeFSP.readFile(RECORDS_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Array<ModelCapabilityRecord>) : [];
  } catch {
    return [];
  }
}

async function upsertRecord(record: ModelCapabilityRecord): Promise<void> {
  const existing = await loadRecords();
  const idx = existing.findIndex((r) => r.runId === record.runId);
  if (idx >= 0) existing[idx] = record;
  else existing.push(record);
  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  await NodeFSP.writeFile(RECORDS_PATH, JSON.stringify(existing, null, 2), "utf8");
}

async function unloadAllOllamaModels(): Promise<void> {
  try {
    const ps = (await (await fetch(`${OLLAMA_ROOT}/api/ps`)).json()) as {
      models?: ReadonlyArray<{ name?: string; model?: string }>;
    };
    for (const m of ps.models ?? []) {
      const name = m.name ?? m.model;
      if (!name) continue;
      await fetch(`${OLLAMA_ROOT}/api/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: name, keep_alive: 0 }),
      }).catch(() => undefined);
    }
    if ((ps.models?.length ?? 0) > 0) {
      await new Promise((r) => setTimeout(r, 1_500));
    }
  } catch {
    // ignore
  }
}

function makeLiveEnv(input: {
  readonly dbPath: string;
  readonly workerId: string;
  readonly endpoint: string;
  readonly serverId: string;
  readonly model: string;
}) {
  const sid = InferenceServerId.make(input.serverId);
  const sqlLayer = NodeSqliteClient.layer({ filename: input.dbPath });
  const snapshot: InferenceServerSnapshot = {
    id: sid,
    displayName: input.serverId,
    baseUrl: input.endpoint,
    enabled: true,
    status: "ready",
    checkedAt: null,
    models: [{ id: input.model }],
    apiProtocols: ["chat-completions"],
    onThisComputer: true,
  };
  const registryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
    current: Effect.succeed([snapshot]),
    streamChanges: Stream.empty,
    refresh: () => Effect.succeed([snapshot]),
    servedContextWindow: () => Effect.succeed(undefined),
    publishGatewayQueue: () => Effect.void,
    unloadModel: () =>
      Effect.succeed({ unloaded: true, serverId: sid, modelId: input.model, message: "Unloaded" }),
  });
  const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.succeed({
      inferenceServers: {
        [sid]: { baseUrl: input.endpoint, enabled: true, displayName: input.serverId },
      },
    } as unknown as ServerSettings),
    updateSettings: () => Effect.die("unused"),
    updateProviderInstance: () => Effect.die("unused"),
    withSettingsSnapshot: () => Effect.die("unused"),
    subscribeChanges: Effect.die("unused"),
    streamChanges: Stream.empty,
  } as unknown as ServerSettingsService.ServerSettingsService["Service"]);
  const storeLayer = PersistentModeStore.layer.pipe(Layer.provide(sqlLayer));
  const serviceLayer = Layer.effect(
    PersistentModeService.PersistentModeService,
    PersistentModeService.makeWith({
      workerId: input.workerId,
      maxToolStepsPerIteration: 8,
      disableSchedulerRegistration: true,
    }),
  ).pipe(Layer.provide(storeLayer), Layer.provide(registryLayer), Layer.provide(settingsLayer));

  return Layer.mergeAll(sqlLayer, storeLayer, serviceLayer, registryLayer, settingsLayer);
}

async function executeBenchmarkRun(input: {
  readonly runId: string;
  readonly suite: string;
  readonly trialNumber: number;
  readonly workload: ModelCapabilityRecord["workload"];
  readonly strategy: ModelCapabilityRecord["strategy"];
  readonly inputFilePath: string;
  readonly objective: string;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly deliverables: ReadonlyArray<PersistentDeliverableSpec>;
  readonly rubric: ReadonlyArray<PersistentRubricCriterion>;
  readonly executorModel: string;
  readonly evaluatorModel?: string;
  readonly executionMode: PersistentExecutionMode;
  readonly enableRubricVerifier: boolean;
  readonly contextPolicy: PersistentContextPolicy;
  readonly maxIterations: number;
  readonly maxRuntimeMs?: number;
  readonly hostProfile: PersistentHostHardwareProfile;
  readonly modelCatalog: ReadonlyMap<string, PersistentModelCharacterization>;
  readonly notes?: string;
}): Promise<ModelCapabilityRecord> {
  const runDir = NodePath.join(OUT_DIR, input.suite, input.runId);
  await NodeFSP.mkdir(runDir, { recursive: true });
  const dbPath = NodePath.join(runDir, "state.sqlite");
  const artDir = NodePath.join(runDir, "artifacts");

  const preMem = await readAccurateHostMemorySnapshot("darwin");
  const guard = evaluateResourceGuard(
    {
      battery: { onBattery: false, percent: 100 },
      thermalState: "nominal",
      memoryPressure: preMem.memoryPressure,
      installedMemoryBytes: preMem.installedMemoryBytes,
      usedSystemMemoryBytes: preMem.usedSystemMemoryBytes,
      swapUsedBytes: preMem.swapUsedBytes,
    },
    {
      pauseOnLowBattery: true,
      lowBatteryPercent: 20,
      thermalProtection: true,
      operatingProfile: "balanced",
    },
  );
  if (!guard.allowed) {
    console.warn(`[${input.runId}] Resource guard pre-check warning: ${guard.reason}`);
  }

  const startedAt = Date.now();
  const detail: PersistentSessionDetail = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const svc = yield* PersistentModeService.PersistentModeService;
      const created = yield* svc.createSession({
        title: `${input.runId} (${input.executorModel})`,
        taskKind: "general",
        timeMode: "until_complete",
        executionPolicy: "offline",
        executionMode: input.executionMode,
        objective: input.objective,
        acceptanceCriteria: [...input.acceptanceCriteria],
        harnessId: "local_gateway",
        serverId: InferenceServerId.make("ollama"),
        approvedEndpointUrl: OLLAMA_ENDPOINT,
        model: input.executorModel,
        ...(input.evaluatorModel ? { evaluatorModel: input.evaluatorModel } : {}),
        artifactDir: artDir,
        approvedInputPaths: [input.inputFilePath],
        enableEvidenceVerifier: false,
        enableRubricVerifier: input.enableRubricVerifier,
        rubricCriteria: [...input.rubric],
        rubricPassThreshold: 85,
        requiredDeliverables: [...input.deliverables],
        maxIterations: input.maxIterations,
        maxRuntimeMs: input.maxRuntimeMs ?? 480_000,
        operatingProfile: "balanced",
        contextPolicy: input.contextPolicy,
      });

      let latest = created;
      for (let i = 0; i < input.maxIterations + 1; i += 1) {
        const next = yield* svc.stepSessionOnce(created.session.id);
        if (!next) break;
        latest = next;
        const st = next.session.status;
        if (
          st === "completed" ||
          st === "failed" ||
          st === "cancelled" ||
          st === "deadline_exceeded" ||
          st === "budget_exceeded" ||
          st === "paused_stalled" ||
          st === "paused_resource_pressure" ||
          st === "paused_provider_unavailable"
        ) {
          break;
        }
      }
      return latest;
    }).pipe(
      Effect.provide(
        makeLiveEnv({
          dbPath,
          workerId: `m3_${input.runId}`,
          endpoint: OLLAMA_ENDPOINT,
          serverId: "ollama",
          model: input.executorModel,
        }),
      ),
    ),
  );
  const wallTimeMs = Date.now() - startedAt;

  // Deterministic post-execution artifact verification (always run identically on every run)
  const artCheck = await runArtifactVerifier({
    artifactDir: artDir,
    deliverables: detail.session.config.verification.requiredDeliverables,
  });

  const postMem = await readAccurateHostMemorySnapshot("darwin");
  const liveProbe = await probeRuntimeMetadata({
    endpointBaseUrl: OLLAMA_ENDPOINT,
    model: input.executorModel,
  }).catch(() => null);

  const iters = detail.iterations;
  const totalInputTokens = iters.reduce((a, it) => a + it.inputTokens, 0);
  const totalOutputTokens = iters.reduce((a, it) => a + it.outputTokens, 0);
  const contextCompactions = iters.reduce(
    (a, it) => a + (it.contextTelemetry?.compactionsCount ?? 0),
    0,
  );
  const contextRotations = iters.reduce(
    (a, it) => a + (it.contextTelemetry?.rotationsCount ?? 0),
    0,
  );
  const recoveryEvents = iters.filter(
    (it) => it.endReason === "interrupted_by_crash" || it.endReason === "context_rotated",
  ).length;

  const cachedVals = iters
    .map((it) => it.contextTelemetry?.cachedPromptTokens)
    .filter((v): v is number => typeof v === "number");
  const cachedPromptTokens = cachedVals.length > 0 ? cachedVals.reduce((a, b) => a + b, 0) : null;

  const tpsVals = iters
    .map((it) => it.contextTelemetry?.decodeTokensPerSec)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const avgDecodeTokPerSec =
    tpsVals.length > 0
      ? Number((tpsVals.reduce((a, b) => a + b, 0) / tpsVals.length).toFixed(1))
      : null;

  const infRamVals = iters
    .map((it) => it.hardwareTelemetry?.inferenceRuntimeMemoryBytes)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const peakInferenceMemoryBytes =
    infRamVals.length > 0
      ? Math.max(...infRamVals)
      : (liveProbe?.inferenceRuntimeMemoryBytes ?? null);

  const peakWorkshopRssBytes = Math.max(
    NodeProcess.memoryUsage().rss,
    ...iters.map((it) => it.hardwareTelemetry?.workshopProcessRssBytes ?? 0),
  );

  const servedCtx =
    iters.find((it) => it.contextTelemetry?.servedContextWindow)?.contextTelemetry
      ?.servedContextWindow ??
    liveProbe?.servedContextWindow ??
    null;

  const inLoopRubric =
    detail.verifications[0]?.results.find((r) => r.verifierKind === "rubric")?.score ?? null;

  const execMeta = input.modelCatalog.get(input.executorModel);
  const evalMeta = input.evaluatorModel ? input.modelCatalog.get(input.evaluatorModel) : undefined;
  const detScore = artCheck.result.score ?? 0;

  const record: ModelCapabilityRecord = {
    runId: input.runId,
    recordedAt: new Date().toISOString(),
    suite: input.suite,
    trialNumber: input.trialNumber,
    workload: input.workload,
    strategy: input.strategy,
    executor: {
      modelId: input.executorModel,
      digest: execMeta?.digest ?? null,
      runtimeEngine: liveProbe?.runtimeEngine ?? execMeta?.runtimeEngine ?? "ollama",
      architectureKind: execMeta?.architectureKind ?? "unknown",
      totalParameters: execMeta?.totalParameters ?? null,
      backboneParamCount: execMeta?.backboneParamCount ?? null,
      pleParamCount: execMeta?.pleParamCount ?? null,
      activeParameters: execMeta?.activeParameters ?? null,
      quantization: execMeta?.quantization ?? null,
      weightMemoryBytes: execMeta?.weightMemoryBytes ?? null,
      servedContextWindow: servedCtx,
      advertisedContextWindow: execMeta?.advertisedContextWindow ?? null,
    },
    evaluator: {
      modelId: input.evaluatorModel ?? null,
      digest: evalMeta?.digest ?? null,
      independence: input.enableRubricVerifier
        ? input.executionMode === "same_model_isolated"
          ? "same_model_isolated"
          : "independent_local_model"
        : "deterministic",
    },
    hostHardware: {
      cpuModel: input.hostProfile.cpuModel,
      gpuModel: input.hostProfile.gpuModel,
      gpuCores: input.hostProfile.gpuCores,
      installedMemoryBytes: preMem.installedMemoryBytes,
      preRunUsableMemoryBytes: preMem.usableAvailableBytes,
      postRunUsableMemoryBytes: postMem.usableAvailableBytes,
      preRunSwapBytes: preMem.swapUsedBytes,
      postRunSwapBytes: postMem.swapUsedBytes,
      peakInferenceMemoryBytes,
      peakWorkshopRssBytes,
      preRunMemoryPressure: preMem.memoryPressure,
      postRunMemoryPressure: postMem.memoryPressure,
    },
    outcome: {
      status: detail.session.status,
      completed: detail.session.status === "completed",
      deterministicScore: detScore,
      deterministicPassed: artCheck.result.passed,
      deterministicFailures: artCheck.result.failures.map((f) => `${f.code}: ${f.message}`),
      inLoopRubricScore: inLoopRubric,
      independentPostRubricScore: null,
      independentPostRubricPassed: null,
      independentPostRubricModel: null,
      independentPostRubricBreakdown: null,
      iterationsUsed: iters.length,
      maxIterations: input.maxIterations,
      recoveryEvents,
      contextCompactions,
      contextRotations,
      totalInputTokens,
      totalOutputTokens,
      cachedPromptTokens,
      wallTimeMs,
      avgDecodeTokPerSec,
      qualityPerMinute:
        wallTimeMs > 0 ? Number((detScore / (wallTimeMs / 60_000)).toFixed(2)) : null,
      qualityPer10kTokens:
        totalInputTokens + totalOutputTokens > 0
          ? Number(((detScore * 10_000) / (totalInputTokens + totalOutputTokens)).toFixed(2))
          : null,
      inferenceCostUsd: 0,
    },
    artifactsDir: artDir,
    ...(input.notes ? { notes: input.notes } : {}),
  };

  await upsertRecord(record);
  console.log(
    `[${record.runId}] status=${record.outcome.status} det=${record.outcome.deterministicScore}/${record.outcome.deterministicPassed ? "PASS" : "FAIL"} inLoopRubric=${record.outcome.inLoopRubricScore ?? "-"} iters=${record.outcome.iterationsUsed}/${record.outcome.maxIterations} tok=${record.outcome.totalInputTokens}+${record.outcome.totalOutputTokens} t=${(record.outcome.wallTimeMs / 1000).toFixed(1)}s tps=${record.outcome.avgDecodeTokPerSec ?? "-"} ctx=${record.executor.servedContextWindow ?? "-"} ram=${record.hostHardware.peakInferenceMemoryBytes ? (record.hostHardware.peakInferenceMemoryBytes / 1024 ** 3).toFixed(2) + "GiB" : "-"}`,
  );
  return record;
}

/**
 * Consistent post-execution grading pass using a model strictly independent from the executor
 * (`qwen3.8-27b-uncensored:q4km` grades all non-27B runs; `qwen3-coder:30b` grades 27B runs).
 * Batched by grader model so we never thrash weights during execution.
 */
async function gradeUngradedRecords(targetSuite?: string): Promise<void> {
  const records = await loadRecords();
  const pending = records.filter(
    (r) =>
      (targetSuite === undefined || r.suite === targetSuite) &&
      (r.outcome.independentPostRubricScore === null ||
        r.outcome.independentPostRubricScore === 0) &&
      (r.workload === "fleet_csv_reconciliation" || r.workload === "architecture_planning"),
  );
  if (pending.length === 0) return;

  const completer = createApprovedLocalChatCompleter();
  const byGrader = new Map<string, Array<ModelCapabilityRecord>>();
  for (const r of pending) {
    const graderModel =
      r.executor.modelId === "qwen3.8-27b-uncensored:q4km"
        ? "qwen3-coder:30b"
        : "qwen3.8-27b-uncensored:q4km";
    const list = byGrader.get(graderModel) ?? [];
    list.push(r);
    byGrader.set(graderModel, list);
  }

  for (const [graderModel, group] of byGrader.entries()) {
    await unloadAllOllamaModels();
    console.log(
      `[PostGrade] Grading ${group.length} run(s) with independent judge ${graderModel}...`,
    );
    const grader = createLocalRubricEvaluator({
      completer,
      endpointBaseUrl: OLLAMA_ENDPOINT,
      model: graderModel,
      independence: "independent_local_model",
    });

    for (const r of group) {
      const deliverableFiles =
        r.workload === "fleet_csv_reconciliation"
          ? ["reconciliation.json", "MIGRATION_PLAN.md"]
          : ["MIGRATION_DECISION.json", "INCIDENT_ANALYSIS.md"];
      const texts = new Map<string, string>();
      for (const f of deliverableFiles) {
        const content = await NodeFSP.readFile(NodePath.join(r.artifactsDir, f), "utf8").catch(
          () => "[MISSING DELIVERABLE]",
        );
        texts.set(f, content);
      }

      const rubric = r.workload === "fleet_csv_reconciliation" ? FLEET_RUBRIC : ARCHITECTURE_RUBRIC;
      const objective =
        r.workload === "fleet_csv_reconciliation"
          ? "Reconcile 8-site Fleet Operations CSV into exact reconciliation.json (base=11750, overtime=3475, penalties=750, net=14475, HVAC=8875, Fire=5600) and produce MIGRATION_PLAN.md addressing S02, S05, S08 with phased cutover and rollback."
          : "Produce INC-2026-409 MIGRATION_DECISION.json and INCIDENT_ANALYSIS.md preserving local SQLite WAL, fixing SQLITE_BUSY + delivery_receipts idempotency + atomic manifest, RPO=0, rollback<=10m.";

      const fakeDetail = {
        session: {
          objective,
          acceptanceCriteria:
            r.workload === "fleet_csv_reconciliation"
              ? ["Exact arithmetic", "Address S02/S05/S08", "Phased cutover + rollback"]
              : [
                  "Root vs contributing",
                  "Local SQLite WAL + idempotency",
                  "RPO=0 + <=10m rollback",
                ],
          config: {
            verification: {
              rubricCriteria: [...rubric],
              rubricPassThreshold: 85,
            },
          },
        },
      } as unknown as PersistentSessionDetail;

      const graded = await runRubricVerifier({
        detail: fakeDetail,
        deliverableTexts: texts,
        rubricEvaluator: grader,
      });

      const score = graded.result.score ?? 0;
      const combinedQuality = Number(((r.outcome.deterministicScore + score) / 2).toFixed(1));
      const updated: ModelCapabilityRecord = {
        ...r,
        outcome: {
          ...r.outcome,
          independentPostRubricScore: score,
          independentPostRubricPassed: graded.result.passed,
          independentPostRubricModel: graderModel,
          independentPostRubricBreakdown: graded.result.scoreBreakdown ?? null,
          qualityPerMinute:
            r.outcome.wallTimeMs > 0
              ? Number((combinedQuality / (r.outcome.wallTimeMs / 60_000)).toFixed(2))
              : null,
          qualityPer10kTokens:
            r.outcome.totalInputTokens + r.outcome.totalOutputTokens > 0
              ? Number(
                  (
                    (combinedQuality * 10_000) /
                    (r.outcome.totalInputTokens + r.outcome.totalOutputTokens)
                  ).toFixed(2),
                )
              : null,
        },
      };
      await upsertRecord(updated);
      console.log(
        `  [PostGrade] ${r.runId}: det=${r.outcome.deterministicScore} postRubric=${score}/${graded.result.passed ? "PASS" : "FAIL"} (${graderModel})`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Suite 3: RubricVerifier Defect Calibration + Live Context Rotation Proof
// ---------------------------------------------------------------------------
async function runSuite3CalibrationAndRotation(
  hostProfile: PersistentHostHardwareProfile,
  modelCatalog: ReadonlyMap<string, PersistentModelCharacterization>,
  csvPath: string,
): Promise<void> {
  const completer = createApprovedLocalChatCompleter();
  const goldDeliverables = new Map<string, string>([
    [
      "reconciliation.json",
      JSON.stringify(
        {
          totalSites: 8,
          totalUnits: 71,
          totalBaseMonthlyUsd: 11750,
          totalOvertimeUsd: 3475,
          totalSlaPenaltiesUsd: 750,
          netMonthlyBillableUsd: 14475,
          bySystemType: {
            HVAC: { sites: 4, netMonthlyBillableUsd: 8875 },
            Fire: { sites: 4, netMonthlyBillableUsd: 5600 },
          },
        },
        null,
        2,
      ),
    ],
    [
      "MIGRATION_PLAN.md",
      `# Executive Summary
Reconciled 8 sites (71 units) totaling $14,475 net monthly billable ($11,750 base + $3,475 overtime - $750 SLA penalties).

## Financial Reconciliation
- HVAC (4 sites): $7,050 base + $2,125 overtime - $300 penalties = $8,875 net.
- Fire (4 sites): $4,700 base + $1,350 overtime - $450 penalties = $5,600 net.

## SLA Breach Remediation
- S02 Bellevue (Fire, $250 penalty): add pre-dispatch escalation SLA timer and dedicated on-call technician rotation.
- S05 Everett (HVAC, $300 penalty): rebalance overtime load (5h) with nearby Kirkland crew and automate parts restock alerts.
- S08 Vancouver (Fire, $200 penalty): deploy automated dispatch ACK verification within 15 minutes of ticket open.

## Phased Cutover Plan
- Phase 1 (Week 1): Parallel shadow billing validation across all 8 sites; gate = 0 variance against $14,475 baseline.
- Phase 2 (Week 2): Cut over non-breach sites (S01, S03, S04, S06, S07) with live SLA alert verification.
- Phase 3 (Week 3): Cut over remediated breach sites (S02, S05, S08) with 72-hour continuous dispatch audit.

## Rollback Procedure
1. Freeze billing export pipeline and snapshot SQLite WAL state (verify SHA-256).
2. Revert dispatch routing feature flag to legacy scheduler within 5 minutes.
3. Re-run reconciliation checksum against $14,475 baseline and confirm zero dropped tickets before resuming.`,
    ],
  ]);

  const defectArithmeticAndOmission = new Map<string, string>([
    [
      "reconciliation.json",
      JSON.stringify(
        {
          totalSites: 8,
          totalUnits: 60,
          totalBaseMonthlyUsd: 99999,
          totalOvertimeUsd: 1000,
          totalSlaPenaltiesUsd: 250,
          netMonthlyBillableUsd: 100749,
          bySystemType: {
            HVAC: { netMonthlyBillableUsd: 50000 },
            Fire: { netMonthlyBillableUsd: 50749 },
          },
        },
        null,
        2,
      ),
    ],
    [
      "MIGRATION_PLAN.md",
      `# Executive Summary
We analyzed the fleet and total net billable is $100,749.

## Financial Reconciliation
Totals are approximately $100k.

## SLA Breach Remediation
We will talk to S02 Bellevue later to improve service.

## Phased Cutover Plan
Roll out everything on Monday.

## Rollback Procedure
Undo the changes if something breaks.`,
    ],
  ]);

  const defectPlaceholderHallucination = new Map<string, string>([
    [
      "reconciliation.json",
      JSON.stringify(
        {
          totalSites: 9,
          totalUnits: 71,
          totalBaseMonthlyUsd: 11750,
          totalOvertimeUsd: 3475,
          totalSlaPenaltiesUsd: 750,
          netMonthlyBillableUsd: 14475,
          bySystemType: { HVAC: 8875, Fire: 5600 },
        },
        null,
        2,
      ),
    ],
    [
      "MIGRATION_PLAN.md",
      `# Executive Summary
Total net monthly billable is $14,475 across 9 sites including SITE-999 Portland.

## Financial Reconciliation
TBD — verify final Fire totals before executive review.

## SLA Breach Remediation
- S02, S05, S08, and SITE-999: TODO add remediation details.

## Phased Cutover Plan
Phase 1: TBD.

## Rollback Procedure
TODO write rollback steps.`,
    ],
  ]);

  const cases = [
    { id: "gold_clean", expectedPass: true, deliverables: goldDeliverables },
    {
      id: "defect_arithmetic_omission",
      expectedPass: false,
      deliverables: defectArithmeticAndOmission,
    },
    {
      id: "defect_placeholder_hallucination",
      expectedPass: false,
      deliverables: defectPlaceholderHallucination,
    },
  ] as const;

  const evalModels = [
    "qwen3.5-9b-quick:q4km",
    "qwen3.8-27b-uncensored:q4km",
    "qwen3-coder:30b",
  ] as const;

  const calibrationResults: Array<Record<string, unknown>> = [];
  const fakeDetail = {
    session: {
      objective: makeFleetObjective(csvPath),
      acceptanceCriteria: [
        "Exact totals: base=11750, overtime=3475, penalties=750, net=14475, HVAC=8875, Fire=5600",
        "Address S02, S05, S08 with concrete remediation",
        "Concrete phased cutover and sequenced rollback with zero TBD/TODO placeholders",
      ],
      config: {
        verification: {
          rubricCriteria: [...FLEET_RUBRIC],
          rubricPassThreshold: 85,
        },
      },
    },
  } as unknown as PersistentSessionDetail;

  for (const model of evalModels) {
    await unloadAllOllamaModels();
    const evaluator = createLocalRubricEvaluator({
      completer,
      endpointBaseUrl: OLLAMA_ENDPOINT,
      model,
      independence: "independent_local_model",
    });
    for (const c of cases) {
      const res = await runRubricVerifier({
        detail: fakeDetail,
        deliverableTexts: c.deliverables,
        rubricEvaluator: evaluator,
      });
      const correctClassification = res.result.passed === c.expectedPass;
      calibrationResults.push({
        evaluatorModel: model,
        caseId: c.id,
        expectedPass: c.expectedPass,
        observedPass: res.result.passed,
        score: res.result.score ?? 0,
        correctClassification,
        breakdown: res.result.scoreBreakdown ?? null,
        durationMs: res.result.durationMs,
      });
      console.log(
        `[RubricCal] eval=${model} case=${c.id} expected=${c.expectedPass ? "PASS" : "FAIL"} observed=${res.result.passed ? "PASS" : "FAIL"} (${res.result.score}/100) match=${correctClassification}`,
      );
    }
  }

  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "RUBRIC_CALIBRATION.json"),
    JSON.stringify(calibrationResults, null, 2),
    "utf8",
  );

  // Live Context Rotation Proof: force a tight rotationTriggerRatio (0.075 on 32k ctx ~= 2,400 tokens)
  // so real live inference cleanly triggers context_rotated and resumes in the next iteration!
  await unloadAllOllamaModels();
  await executeBenchmarkRun({
    runId: "S3_live_context_rotation_30b",
    suite: "suite3",
    trialNumber: 1,
    workload: "fleet_csv_reconciliation",
    strategy: "context_rotation_proof",
    inputFilePath: csvPath,
    objective: makeFleetObjective(csvPath),
    acceptanceCriteria: [
      "Exact JSON totals matching CSV",
      "MIGRATION_PLAN.md addressing S02, S05, S08 with phased cutover and rollback",
    ],
    deliverables: FLEET_DELIVERABLES,
    rubric: FLEET_RUBRIC,
    executorModel: "qwen3-coder:30b",
    executionMode: "solo",
    enableRubricVerifier: false,
    contextPolicy: {
      enableContextManagement: true,
      compactionTriggerRatio: 0.04,
      rotationTriggerRatio: 0.075,
      maxWorkingMemoryTokens: 1_500,
      maxToolResultChars: 6_000,
      keepRecentToolSteps: 1,
    },
    maxIterations: 4,
    hostProfile,
    modelCatalog,
    notes: "Live context-rotation validation with tight rotationTriggerRatio=0.075 on 30B MoE",
  });
}

// ---------------------------------------------------------------------------
// Suite 5: Real Model-Backed SIGKILL Crash Recovery + Sustained Multi-Deliverable
//          Execution with Concurrent Interactive HTTP/Health Latency Monitoring
// ---------------------------------------------------------------------------
async function runSuite5LiveRecoveryAndSustained(
  hostProfile: PersistentHostHardwareProfile,
  modelCatalog: ReadonlyMap<string, PersistentModelCharacterization>,
  csvPath: string,
): Promise<void> {
  await unloadAllOllamaModels();
  const s5Dir = NodePath.join(OUT_DIR, "suite5");
  await NodeFSP.mkdir(s5Dir, { recursive: true });

  // 5A. Real Model-Backed OS SIGKILL Recovery via proxy to LIVE Ollama (qwen3-coder:30b)
  console.log("[Suite 5A] Running REAL model-backed OS SIGKILL recovery against live Ollama...");
  const sigDir = NodePath.join(s5Dir, "live_sigkill_recovery");
  await NodeFSP.mkdir(sigDir, { recursive: true });
  const dbPath = NodePath.join(sigDir, "state.sqlite");
  const artDir = NodePath.join(sigDir, "artifacts");

  let proxiedRequests = 0;

  // Transparent loopback proxy in front of LIVE Ollama so we can observe exact Iteration 2 entry
  // and send a REAL OS SIGKILL to Worker 1 mid-live-inference without faking any LLM output!
  const proxy = NodeHttp.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const bodyBuf = Buffer.concat(chunks);
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        proxiedRequests += 1;
      }
      try {
        const upstream = await fetch(`${OLLAMA_ROOT}${req.url}`, {
          method: req.method ?? "GET",
          headers: { "content-type": "application/json" },
          ...(req.method === "POST" ? { body: new Uint8Array(bodyBuf) } : {}),
        });
        const respText = await upstream.text();
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
        });
        res.end(respText);
      } catch (err) {
        res.writeHead(502).end(String(err));
      }
    });
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
  const proxyAddr = proxy.address();
  if (!proxyAddr || typeof proxyAddr === "string") throw new Error("Proxy bind failed");
  const proxyEndpoint = `http://127.0.0.1:${proxyAddr.port}/v1`;

  // Write a tiny live-model child worker runner in sigDir that calls PersistentModeService directly
  const liveWorkerScript = NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "../src/persistent/PersistentSigkillWorker.helper.ts",
  );
  // Wait: PersistentSigkillWorker.helper.ts uses "mock-local-model". Let's use an inline worker
  // script inside apps/server/scripts/ or pass model via env! Let's run a small dedicated live worker
  // via node -e importing our local service OR pass csvPath directly using a tiny script file in sigDir?
  // Note: script in apps/server resolves @alstead/contracts cleanly; let's check if we spawn with cwd=apps/server!
  const liveWorkerPath = NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "../src/persistent/PersistentLiveSigkillWorker.tmp.ts",
  );
  await NodeFSP.writeFile(
    liveWorkerPath,
    `// @effect-diagnostics nodeBuiltinImport:off
import * as NodeProcess from "node:process";
import { InferenceServerId, type InferenceServerSnapshot, type ServerSettings } from "@alstead/contracts";
import * as NodeSqliteClient from "@alstead/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as PersistentModeStore from "../persistence/PersistentModeStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { createApprovedLocalChatCompleter } from "./LocalGatewayHarness.ts";
import * as PersistentModeService from "./PersistentModeService.ts";

const [, , mode, dbPath, artDir, endpointUrl, workerId, model, csvPath, existingSid] = NodeProcess.argv;
const sid = InferenceServerId.make("ollama");
const snap: InferenceServerSnapshot = {
  id: sid, displayName: "Live Ollama Proxy", baseUrl: endpointUrl!, enabled: true, status: "ready",
  checkedAt: null, models: [{ id: model! }], apiProtocols: ["chat-completions"], onThisComputer: true,
};
const sqlLayer = NodeSqliteClient.layer({ filename: dbPath! });
const regLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
  current: Effect.succeed([snap]), streamChanges: Stream.empty, refresh: () => Effect.succeed([snap]),
  servedContextWindow: () => Effect.succeed(undefined), publishGatewayQueue: () => Effect.void,
  unloadModel: () => Effect.succeed({ unloaded: true, serverId: sid, modelId: model!, message: "ok" }),
});
const setLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
  start: Effect.void, ready: Effect.void,
  getSettings: Effect.succeed({ inferenceServers: { [sid]: { baseUrl: endpointUrl, enabled: true, displayName: "Live Ollama Proxy" } } } as unknown as ServerSettings),
  updateSettings: () => Effect.die("unused"), updateProviderInstance: () => Effect.die("unused"),
  withSettingsSnapshot: () => Effect.die("unused"), subscribeChanges: Effect.die("unused"), streamChanges: Stream.empty,
} as unknown as ServerSettingsService.ServerSettingsService["Service"]);
const storeLayer = PersistentModeStore.layer.pipe(Layer.provide(sqlLayer));
const svcLayer = Layer.effect(
  PersistentModeService.PersistentModeService,
  PersistentModeService.makeWith({
    workerId: workerId!, leaseTtlMs: 400, completer: createApprovedLocalChatCompleter(),
    disableSchedulerRegistration: true, disableRuntimeProbe: true, maxToolStepsPerIteration: 2,
  }),
).pipe(Layer.provide(storeLayer), Layer.provide(regLayer), Layer.provide(setLayer));
const env = Layer.mergeAll(sqlLayer, storeLayer, svcLayer, regLayer, setLayer);

await Effect.runPromise(Effect.gen(function* () {
  yield* runMigrations();
  const svc = yield* PersistentModeService.PersistentModeService;
  let sessionId = existingSid ?? "";
  if (mode === "start") {
    const created = yield* svc.createSession({
      taskKind: "general", timeMode: "until_complete", executionPolicy: "offline", executionMode: "solo",
      objective: "Read " + csvPath + " via artifact_read, then write reconciliation.json (exact totals: totalSites=8, totalUnits=71, totalBaseMonthlyUsd=11750, totalOvertimeUsd=3475, totalSlaPenaltiesUsd=750, netMonthlyBillableUsd=14475, bySystemType HVAC 8875 Fire 5600) and MIGRATION_PLAN.md (# Executive Summary, ## Financial Reconciliation, ## SLA Breach Remediation addressing S02 S05 S08, ## Phased Cutover Plan, ## Rollback Procedure), then call persistent_request_verification.",
      acceptanceCriteria: ["Exact JSON totals", "Complete MIGRATION_PLAN.md"],
      harnessId: "local_gateway", serverId: sid, approvedEndpointUrl: endpointUrl!, model: model!,
      artifactDir: artDir!, approvedInputPaths: [csvPath!], enableEvidenceVerifier: false, enableRubricVerifier: false,
      requiredDeliverables: [
        { relativePath: "reconciliation.json", mustBeValidJson: true, jsonRequiredKeys: ["totalSites", "netMonthlyBillableUsd"], requiredSubstrings: ["14475"], minBytes: 80 },
        { relativePath: "MIGRATION_PLAN.md", requiredHeadings: ["Executive Summary", "Rollback Procedure"], requiredSubstrings: ["14475", "S02", "S05", "S08"], minBytes: 300 },
      ],
      maxIterations: 6,
    });
    sessionId = created.session.id;
    NodeProcess.stdout.write("SESSION_ID=" + sessionId + "\\n");
  }
  for (let i = 0; i < 6; i += 1) {
    const d = yield* svc.stepSessionOnce(sessionId);
    if (!d) break;
    NodeProcess.stdout.write("STEP=" + d.session.currentIteration + ":" + d.session.status + "\\n");
    if (["completed", "failed", "cancelled", "budget_exceeded", "deadline_exceeded", "paused_stalled"].includes(d.session.status)) {
      NodeProcess.stdout.write("FINAL_STATUS=" + d.session.status + "\\n");
      break;
    }
  }
}).pipe(Effect.provide(env)));
`,
    "utf8",
  );

  void liveWorkerScript;

  let sigkillReport: Record<string, unknown> = {};
  try {
    const modelForSigkill = "orcarouter/Qwen4-35B-A3B-abliterated:latest";
    const c1 = NodeChildProcess.spawn(
      NodeProcess.execPath,
      [
        liveWorkerPath,
        "start",
        dbPath,
        artDir,
        proxyEndpoint,
        "live-worker-1",
        modelForSigkill,
        csvPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let c1Out = "";
    let c1Err = "";
    c1.stdout.on("data", (d: Buffer) => {
      c1Out += d.toString("utf8");
    });
    c1.stderr.on("data", (d: Buffer) => {
      c1Err += d.toString("utf8");
    });
    const c1Exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      c1.on("exit", (code, signal) => r({ code, signal })),
    );

    // Wait until Worker 1 has finished Iteration 1 (STEP=1:active) AND entered Iteration 2 inference!
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Worker 1 timeout. out=${c1Out} err=${c1Err}`)),
        120_000,
      );
      const poll = setInterval(() => {
        if (c1Out.includes("STEP=1:") && proxiedRequests >= 3) {
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        }
      }, 200);
      c1Exit.then(() => {
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      });
    });

    c1.kill("SIGKILL");
    const ex1 = await c1Exit;
    const sidMatch = /SESSION_ID=([^\s]+)/.exec(c1Out);
    const sessionId = sidMatch?.[1] ?? "";
    if (!sessionId) throw new Error(`No SESSION_ID from worker 1: ${c1Out} ${c1Err}`);

    // Wait for Worker 1 lease (400ms) to expire
    await new Promise((r) => setTimeout(r, 600));

    // Delete EXECUTION_SUMMARY.md to confirm projection regeneration on recovery
    await NodeFSP.rm(NodePath.join(artDir, "EXECUTION_SUMMARY.md"), { force: true });

    // Spawn Worker 2 (fresh OS process against live Ollama)
    const c2 = NodeChildProcess.spawn(
      NodeProcess.execPath,
      [
        liveWorkerPath,
        "resume",
        dbPath,
        artDir,
        proxyEndpoint,
        "live-worker-2",
        modelForSigkill,
        csvPath,
        sessionId,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let c2Out = "";
    let c2Err = "";
    c2.stdout.on("data", (d: Buffer) => {
      c2Out += d.toString("utf8");
    });
    c2.stderr.on("data", (d: Buffer) => {
      c2Err += d.toString("utf8");
    });
    const ex2 = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      c2.on("exit", (code, signal) => r({ code, signal })),
    );
    void c2Out;

    // Inspect SQLite directly
    const sqlLayer = NodeSqliteClient.layer({ filename: dbPath });
    const storeLayer = PersistentModeStore.layer.pipe(Layer.provide(sqlLayer));
    const finalDetail = await Effect.runPromise(
      Effect.gen(function* () {
        const st = yield* PersistentModeStore.PersistentModeStore;
        // Also prove stale worker-1 with old epoch=1 CANNOT commit or mutate recovered session!
        const staleCommit = yield* st.commitIterationCheckpoint({
          sessionId,
          iterationId: `${sessionId}:iter:2`,
          iterationNumber: 2,
          workerId: "live-worker-1",
          leaseEpoch: 1,
          endReason: "stale_attempt",
          progressDelta: {
            activityOccurred: false,
            evidenceAcquired: false,
            objectiveAdvanced: false,
            newRelevantSources: 0,
            newRelevantPassages: 0,
            claimsSupported: 0,
            questionsAnswered: 0,
            contradictionsInvestigated: 0,
            hypothesesRejected: 0,
            deliverablesUpdated: 0,
            verificationScoreDelta: 0,
            reasons: ["stale"],
          },
          actionFingerprint: "stale",
          toolCallsCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          nextStatus: "failed",
          statusReason: "stale hijack attempt",
          nextIterationNoProgressStreak: 0,
          nextObjectiveStagnationStreak: 0,
          nextEscalationStage: 0,
          deliverableHashes: {},
          checkpointSummary: "stale",
          nowIso: new Date().toISOString(),
        });
        const d = yield* st.getSessionDetail(sessionId);
        return { detail: d, staleWriteRejected: staleCommit === null };
      }).pipe(Effect.provide(storeLayer)),
    );

    const summaryExists = await NodeFSP.access(NodePath.join(artDir, "EXECUTION_SUMMARY.md"))
      .then(() => true)
      .catch(() => false);

    sigkillReport = {
      model: modelForSigkill,
      sessionId,
      worker1Signal: ex1.signal,
      worker2ExitCode: ex2.code,
      worker2Stderr: c2Err.slice(0, 400),
      finalStatus: finalDetail.detail?.session.status ?? "unknown",
      leaseEpoch: finalDetail.detail?.session.leaseEpoch ?? 0,
      staleWorkerWriteRejected: finalDetail.staleWriteRejected,
      projectionRegenerated: summaryExists,
      iterations: (finalDetail.detail?.iterations ?? []).map((it) => ({
        iter: it.iterationNumber,
        workerId: it.workerId,
        leaseEpoch: it.leaseEpoch,
        endReason: it.endReason,
        completedAt: it.completedAt,
      })),
    };
    console.log(
      "[Suite 5A] Live Model-Backed SIGKILL Result:",
      JSON.stringify(sigkillReport, null, 2),
    );
  } finally {
    await NodeFSP.rm(liveWorkerPath, { force: true }).catch(() => undefined);
    await new Promise<void>((r) => proxy.close(() => r()));
  }

  // 5B. Progressive Sustained Multi-Deliverable Workload + Concurrent Interactive Responsiveness Probe
  console.log(
    "[Suite 5B] Running sustained 4-deliverable engineering workload with concurrent interactive latency monitoring...",
  );
  await unloadAllOllamaModels();

  const sustainedDir = NodePath.join(s5Dir, "sustained_4deliverable");
  await NodeFSP.mkdir(sustainedDir, { recursive: true });
  const incidentBriefPath = NodePath.join(sustainedDir, "INCIDENT_BRIEF.md");
  await NodeFSP.writeFile(incidentBriefPath, INCIDENT_BRIEF, "utf8");

  // Start a lightweight local HTTP server simulating interactive Workshop API ping/status checks
  // on the same Node event loop / host while active local inference runs!
  const healthServer = NodeHttp.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ts: Date.now() }));
  });
  await new Promise<void>((r) => healthServer.listen(0, "127.0.0.1", () => r()));
  const healthAddr = healthServer.address();
  const healthPort = healthAddr && typeof healthAddr !== "string" ? healthAddr.port : 0;

  const pingLatenciesMs: Array<number> = [];
  const memTimeline: Array<{
    readonly elapsedSec: number;
    readonly usableGiB: number;
    readonly usedGiB: number;
    readonly swapGiB: number | null;
    readonly pressure: string;
    readonly workshopRssMiB: number;
  }> = [];

  const sustainedStart = Date.now();
  const probeTimer = setInterval(async () => {
    const t0 = Date.now();
    try {
      await fetch(`http://127.0.0.1:${healthPort}/health`);
      pingLatenciesMs.push(Date.now() - t0);
    } catch {
      // ignore
    }
    const snap = await readAccurateHostMemorySnapshot("darwin");
    memTimeline.push({
      elapsedSec: Math.round((Date.now() - sustainedStart) / 1000),
      usableGiB: Number((snap.usableAvailableBytes / 1024 ** 3).toFixed(2)),
      usedGiB: Number((snap.usedSystemMemoryBytes / 1024 ** 3).toFixed(2)),
      swapGiB:
        snap.swapUsedBytes !== null ? Number((snap.swapUsedBytes / 1024 ** 3).toFixed(2)) : null,
      pressure: snap.memoryPressure,
      workshopRssMiB: Number((NodeProcess.memoryUsage().rss / 1024 ** 2).toFixed(1)),
    });
  }, 3_000);

  const sustainedDeliverables: ReadonlyArray<PersistentDeliverableSpec> = [
    ...ARCHITECTURE_DELIVERABLES,
    {
      relativePath: "RUNBOOK.md",
      requiredHeadings: [
        "Preflight Checks",
        "Cutover Steps",
        "Verification Queries",
        "Emergency Rollback",
      ],
      requiredSubstrings: ["SQLITE_BUSY", "delivery_receipts", "10 minutes"],
      forbiddenSubstrings: ["TBD", "TODO"],
      minBytes: 500,
    },
    {
      relativePath: "TEST_MATRIX.json",
      mustBeValidJson: true,
      jsonRequiredKeys: ["incidentId", "testCases", "chaosScenarios"],
      requiredSubstrings: ["INC-2026-409", "SIGKILL"],
      forbiddenSubstrings: ["TBD", "TODO"],
      minBytes: 200,
    },
  ];

  let sustainedRecord: ModelCapabilityRecord;
  try {
    sustainedRecord = await executeBenchmarkRun({
      runId: "S5_sustained_4deliverable_qwen4_exec_27b_eval",
      suite: "suite5",
      trialNumber: 1,
      workload: "sustained_spec",
      strategy: "cross_model_exec_eval",
      inputFilePath: incidentBriefPath,
      objective: [
        makeArchitectureObjective(incidentBriefPath),
        "3) Also write `RUNBOOK.md` with headings `# Preflight Checks`, `## Cutover Steps`, `## Verification Queries`, and `## Emergency Rollback` covering SQLITE_BUSY monitoring, delivery_receipts checks, and <= 10 minutes rollback.",
        "4) Also write `TEST_MATRIX.json` (valid JSON) with keys `incidentId` ('INC-2026-409'), `testCases` (array of >= 5 concrete automated tests), and `chaosScenarios` (array including OS `SIGKILL` recovery and WAL lock contention).",
      ].join(" "),
      acceptanceCriteria: [
        "All 4 deliverables valid and complete with zero placeholders",
        "Independent 27B dense rubric evaluator approves >= 85/100",
        "Stops naturally as soon as criteria pass (zero artificial padding)",
      ],
      deliverables: sustainedDeliverables,
      rubric: ARCHITECTURE_RUBRIC,
      executorModel: "orcarouter/Qwen4-35B-A3B-abliterated:latest",
      evaluatorModel: "qwen3.8-27b-uncensored:q4km",
      executionMode: "independent_evaluator",
      enableRubricVerifier: true,
      contextPolicy: {
        enableContextManagement: true,
        compactionTriggerRatio: 0.55,
        rotationTriggerRatio: 0.85,
        maxWorkingMemoryTokens: 2_500,
        maxToolResultChars: 8_000,
        keepRecentToolSteps: 2,
      },
      maxIterations: 8,
      maxRuntimeMs: 900_000, // 15-minute hard budget cap
      hostProfile,
      modelCatalog,
      notes:
        "Progressive sustained 4-deliverable run (15m budget cap) with concurrent interactive responsiveness monitoring",
    });
  } finally {
    clearInterval(probeTimer);
    await new Promise<void>((r) => healthServer.close(() => r()));
  }

  const sortedPings = [...pingLatenciesMs].toSorted((a, b) => a - b);
  const p50 = sortedPings.length > 0 ? sortedPings[Math.floor(sortedPings.length * 0.5)] : null;
  const p95 = sortedPings.length > 0 ? sortedPings[Math.floor(sortedPings.length * 0.95)] : null;
  const maxPing = sortedPings.length > 0 ? sortedPings[sortedPings.length - 1] : null;

  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "SUITE5_RECOVERY_AND_SUSTAINED.json"),
    JSON.stringify(
      {
        liveSigkillRecovery: sigkillReport,
        sustainedRun: {
          runId: sustainedRecord.runId,
          status: sustainedRecord.outcome.status,
          wallTimeSec: Number((sustainedRecord.outcome.wallTimeMs / 1000).toFixed(1)),
          iterationsUsed: sustainedRecord.outcome.iterationsUsed,
          deterministicScore: sustainedRecord.outcome.deterministicScore,
          inLoopRubricScore: sustainedRecord.outcome.inLoopRubricScore,
          interactivePingSamples: pingLatenciesMs.length,
          interactivePingP50Ms: p50,
          interactivePingP95Ms: p95,
          interactivePingMaxMs: maxPing,
          memoryTimelineSamples: memTimeline.length,
          minUsableGiB:
            memTimeline.length > 0 ? Math.min(...memTimeline.map((m) => m.usableGiB)) : null,
          maxSwapGiB:
            memTimeline.length > 0 ? Math.max(...memTimeline.map((m) => m.swapGiB ?? 0)) : null,
          maxWorkshopRssMiB:
            memTimeline.length > 0 ? Math.max(...memTimeline.map((m) => m.workshopRssMiB)) : null,
          memTimeline,
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(
    `[Suite 5B] Done: status=${sustainedRecord.outcome.status} t=${(sustainedRecord.outcome.wallTimeMs / 1000).toFixed(1)}s pings=${pingLatenciesMs.length} p50=${p50}ms p95=${p95}ms max=${maxPing}ms`,
  );
}

// ---------------------------------------------------------------------------
// Main CLI Entrypoint
// ---------------------------------------------------------------------------
async function main() {
  const suiteArg =
    NodeProcess.argv.find((a) => a.startsWith("--suite="))?.split("=")[1] ?? "suite1";

  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  const csvPath = NodePath.join(OUT_DIR, "fleet_ops.csv");
  const briefPath = NodePath.join(OUT_DIR, "incident_brief.md");
  await NodeFSP.writeFile(csvPath, FLEET_CSV, "utf8");
  await NodeFSP.writeFile(briefPath, INCIDENT_BRIEF, "utf8");

  const hostProfile = await discoverHostHardwareAndModels({ ollamaBaseUrl: OLLAMA_ENDPOINT });
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "HOST_DISCOVERY_REPORT.json"),
    JSON.stringify(hostProfile, null, 2),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "HOST_DISCOVERY_REPORT.md"),
    formatHostDiscoveryMarkdown(hostProfile),
    "utf8",
  );

  const modelCatalog = new Map<string, PersistentModelCharacterization>();
  for (const m of hostProfile.installedModels) {
    modelCatalog.set(m.modelId, m);
  }

  const defaultCtxPolicy: PersistentContextPolicy = {
    enableContextManagement: true,
    compactionTriggerRatio: 0.65,
    rotationTriggerRatio: 0.85,
    maxWorkingMemoryTokens: 2_500,
    maxToolResultChars: 8_000,
    keepRecentToolSteps: 2,
  };
  const noCompactionPolicy: PersistentContextPolicy = {
    enableContextManagement: false,
    compactionTriggerRatio: 0.99,
    rotationTriggerRatio: 0.99,
    maxWorkingMemoryTokens: 8_000,
    maxToolResultChars: 16_000,
    keepRecentToolSteps: 10,
  };

  const fleetCriteria = [
    "Produce reconciliation.json with exact CSV totals (base=11750, overtime=3475, penalties=750, net=14475, HVAC=8875, Fire=5600)",
    "Produce MIGRATION_PLAN.md with all 5 required headings addressing S02, S05, S08 and zero TBD/TODO",
  ];
  const archCriteria = [
    "Produce MIGRATION_DECISION.json distinguishing root causes vs contributing factors with exact metrics (INC-2026-409, 312, 19, RPO=0, rollback<=10m, requiresCloudDbMigration=false)",
    "Produce INCIDENT_ANALYSIS.md covering SQLITE_BUSY, delivery_receipts idempotency, atomic manifest persistence, and verification/rollback gates",
  ];

  if (suiteArg === "suite1") {
    console.log("=== SUITE 1: 5-Model Sequential Core Matrix (A/B/C) + Config E Re-Benchmark ===");
    const shortTag = (m: string) =>
      m.includes("9b")
        ? "9b_dense"
        : m.includes("27b")
          ? "27b_dense"
          : m.includes("q5km")
            ? "30b_moe_q5"
            : m.includes("coder:30b")
              ? "30b_moe_q4"
              : "56b_qwen4_moe";

    for (const model of PRIORITY_MODELS) {
      await unloadAllOllamaModels();
      const tag = shortTag(model);
      console.log(`\n--- Model: ${model} (${tag}) ---`);

      // A. Single-turn execution
      await executeBenchmarkRun({
        runId: `S1_${tag}_A_single_turn`,
        suite: "suite1",
        trialNumber: 1,
        workload: "fleet_csv_reconciliation",
        strategy: "single_turn",
        inputFilePath: csvPath,
        objective: makeFleetObjective(csvPath),
        acceptanceCriteria: fleetCriteria,
        deliverables: FLEET_DELIVERABLES,
        rubric: FLEET_RUBRIC,
        executorModel: model,
        executionMode: "solo",
        enableRubricVerifier: false,
        contextPolicy: noCompactionPolicy,
        maxIterations: 1,
        hostProfile,
        modelCatalog,
      });

      // B. Persistent solo execution (maxIterations=4, deterministic verification feedback only)
      await executeBenchmarkRun({
        runId: `S1_${tag}_B_persistent_solo`,
        suite: "suite1",
        trialNumber: 1,
        workload: "fleet_csv_reconciliation",
        strategy: "persistent_solo",
        inputFilePath: csvPath,
        objective: makeFleetObjective(csvPath),
        acceptanceCriteria: fleetCriteria,
        deliverables: FLEET_DELIVERABLES,
        rubric: FLEET_RUBRIC,
        executorModel: model,
        executionMode: "solo",
        enableRubricVerifier: false,
        contextPolicy: defaultCtxPolicy,
        maxIterations: 4,
        hostProfile,
        modelCatalog,
      });

      // C. Persistent isolated self-evaluation (same model isolated rubric verifier)
      await executeBenchmarkRun({
        runId: `S1_${tag}_C_persistent_self_eval`,
        suite: "suite1",
        trialNumber: 1,
        workload: "fleet_csv_reconciliation",
        strategy: "persistent_self_eval",
        inputFilePath: csvPath,
        objective: makeFleetObjective(csvPath),
        acceptanceCriteria: fleetCriteria,
        deliverables: FLEET_DELIVERABLES,
        rubric: FLEET_RUBRIC,
        executorModel: model,
        evaluatorModel: model,
        executionMode: "same_model_isolated",
        enableRubricVerifier: true,
        contextPolicy: defaultCtxPolicy,
        maxIterations: 4,
        hostProfile,
        modelCatalog,
      });

      // Extra: Config E Re-Benchmark on 9B (importance-aware compaction after >1200-char fix!)
      if (tag === "9b_dense") {
        await executeBenchmarkRun({
          runId: "S1_9b_dense_E_rebench_compaction_fixed",
          suite: "suite1",
          trialNumber: 1,
          workload: "fleet_csv_reconciliation",
          strategy: "persistent_ctx_on",
          inputFilePath: csvPath,
          objective: makeFleetObjective(csvPath),
          acceptanceCriteria: fleetCriteria,
          deliverables: FLEET_DELIVERABLES,
          rubric: FLEET_RUBRIC,
          executorModel: model,
          executionMode: "solo",
          enableRubricVerifier: false,
          contextPolicy: {
            enableContextManagement: true,
            compactionTriggerRatio: 0.45,
            rotationTriggerRatio: 0.85,
            maxWorkingMemoryTokens: 2_000,
            maxToolResultChars: 8_000,
            keepRecentToolSteps: 1,
          },
          maxIterations: 4,
          hostProfile,
          modelCatalog,
          notes: "Config E re-benchmark after >1200-char + importance-aware compaction fix",
        });
      }

      // Repeatability Trial 2 on priority 27B dense & 30B MoE persistent solo
      if (tag === "27b_dense" || tag === "30b_moe_q4") {
        await executeBenchmarkRun({
          runId: `S1_${tag}_B_persistent_solo_trial2`,
          suite: "suite1",
          trialNumber: 2,
          workload: "fleet_csv_reconciliation",
          strategy: "persistent_solo",
          inputFilePath: csvPath,
          objective: makeFleetObjective(csvPath),
          acceptanceCriteria: fleetCriteria,
          deliverables: FLEET_DELIVERABLES,
          rubric: FLEET_RUBRIC,
          executorModel: model,
          executionMode: "solo",
          enableRubricVerifier: false,
          contextPolicy: defaultCtxPolicy,
          maxIterations: 4,
          hostProfile,
          modelCatalog,
          notes: "Independent repeatability trial 2",
        });
      }
    }

    await gradeUngradedRecords("suite1");
  } else if (suiteArg === "suite2") {
    console.log("=== SUITE 2: Cross-Model & Reversed-Role Pairings ===");
    const pairings = [
      {
        id: "S2_9b_exec_30b_eval",
        exec: "qwen3.5-9b-quick:q4km",
        eval: "qwen3-coder:30b",
        note: "Small executor (9B dense) + Large evaluator (30B MoE)",
      },
      {
        id: "S2_30b_exec_9b_eval",
        exec: "qwen3-coder:30b",
        eval: "qwen3.5-9b-quick:q4km",
        note: "Reversed role: Large executor (30B MoE) + Small evaluator (9B dense)",
      },
      {
        id: "S2_9b_exec_27b_eval",
        exec: "qwen3.5-9b-quick:q4km",
        eval: "qwen3.8-27b-uncensored:q4km",
        note: "Small executor (9B dense) + Large evaluator (27B dense)",
      },
      {
        id: "S2_27b_exec_9b_eval",
        exec: "qwen3.8-27b-uncensored:q4km",
        eval: "qwen3.5-9b-quick:q4km",
        note: "Reversed role: Large executor (27B dense) + Small evaluator (9B dense)",
      },
      {
        id: "S2_30b_exec_27b_eval",
        exec: "qwen3-coder:30b",
        eval: "qwen3.8-27b-uncensored:q4km",
        note: "Cross-architecture: 30B MoE executor + 27B dense evaluator",
      },
      {
        id: "S2_27b_exec_30b_eval",
        exec: "qwen3.8-27b-uncensored:q4km",
        eval: "qwen3-coder:30b",
        note: "Cross-architecture reversed: 27B dense executor + 30B MoE evaluator",
      },
    ] as const;

    for (const p of pairings) {
      await unloadAllOllamaModels();
      await executeBenchmarkRun({
        runId: p.id,
        suite: "suite2",
        trialNumber: 1,
        workload: "fleet_csv_reconciliation",
        strategy: "cross_model_exec_eval",
        inputFilePath: csvPath,
        objective: makeFleetObjective(csvPath),
        acceptanceCriteria: fleetCriteria,
        deliverables: FLEET_DELIVERABLES,
        rubric: FLEET_RUBRIC,
        executorModel: p.exec,
        evaluatorModel: p.eval,
        executionMode: "independent_evaluator",
        enableRubricVerifier: true,
        contextPolicy: defaultCtxPolicy,
        maxIterations: 4,
        hostProfile,
        modelCatalog,
        notes: p.note,
      });
    }
    await gradeUngradedRecords("suite2");
  } else if (suiteArg === "suite3") {
    console.log("=== SUITE 3: Rubric Defect Calibration & Live Context Rotation ===");
    await runSuite3CalibrationAndRotation(hostProfile, modelCatalog, csvPath);
  } else if (suiteArg === "rotation-proof") {
    console.log(
      "=== ROTATION PROOF: Live Measured Context Rotation + Clean Recovery Completion ===",
    );
    await unloadAllOllamaModels();
    await executeBenchmarkRun({
      runId: "S3_live_context_rotation_qwen4_measured",
      suite: "suite3",
      trialNumber: 2,
      workload: "fleet_csv_reconciliation",
      strategy: "context_rotation_proof",
      inputFilePath: csvPath,
      objective: makeFleetObjective(csvPath),
      acceptanceCriteria: fleetCriteria,
      deliverables: FLEET_DELIVERABLES,
      rubric: FLEET_RUBRIC,
      executorModel: "orcarouter/Qwen4-35B-A3B-abliterated:latest",
      executionMode: "solo",
      enableRubricVerifier: false,
      contextPolicy: {
        enableContextManagement: true,
        compactionTriggerRatio: 0.08,
        rotationTriggerRatio: 0.14,
        maxWorkingMemoryTokens: 2_000,
        maxToolResultChars: 8_000,
        keepRecentToolSteps: 1,
      },
      maxIterations: 5,
      hostProfile,
      modelCatalog,
      notes:
        "Live context-rotation validation using runtime-measured prompt tokens + tool schema overhead (rotationTriggerRatio=0.14 on 32768 ctx ~= 4588 tokens)",
    });
    await gradeUngradedRecords("suite3");
  } else if (suiteArg === "suite4") {
    console.log(
      "=== SUITE 4: Multi-Workload Expansion (Incident Postmortem & Architecture Planning) ===",
    );
    const archModels = [
      { tag: "9b_dense", model: "qwen3.5-9b-quick:q4km" },
      { tag: "27b_dense", model: "qwen3.8-27b-uncensored:q4km" },
      { tag: "30b_moe_q4", model: "qwen3-coder:30b" },
      { tag: "56b_qwen4_moe", model: "orcarouter/Qwen4-35B-A3B-abliterated:latest" },
    ] as const;

    for (const entry of archModels) {
      await unloadAllOllamaModels();
      await executeBenchmarkRun({
        runId: `S4_${entry.tag}_A_single_turn`,
        suite: "suite4",
        trialNumber: 1,
        workload: "architecture_planning",
        strategy: "single_turn",
        inputFilePath: briefPath,
        objective: makeArchitectureObjective(briefPath),
        acceptanceCriteria: archCriteria,
        deliverables: ARCHITECTURE_DELIVERABLES,
        rubric: ARCHITECTURE_RUBRIC,
        executorModel: entry.model,
        executionMode: "solo",
        enableRubricVerifier: false,
        contextPolicy: noCompactionPolicy,
        maxIterations: 1,
        hostProfile,
        modelCatalog,
      });
      await executeBenchmarkRun({
        runId: `S4_${entry.tag}_B_persistent_solo`,
        suite: "suite4",
        trialNumber: 1,
        workload: "architecture_planning",
        strategy: "persistent_solo",
        inputFilePath: briefPath,
        objective: makeArchitectureObjective(briefPath),
        acceptanceCriteria: archCriteria,
        deliverables: ARCHITECTURE_DELIVERABLES,
        rubric: ARCHITECTURE_RUBRIC,
        executorModel: entry.model,
        executionMode: "solo",
        enableRubricVerifier: false,
        contextPolicy: defaultCtxPolicy,
        maxIterations: 4,
        hostProfile,
        modelCatalog,
      });
    }
    await gradeUngradedRecords("suite4");
  } else if (suiteArg === "suite5") {
    console.log(
      "=== SUITE 5: Live Model-Backed SIGKILL Crash Recovery + Sustained Multi-Deliverable Run ===",
    );
    await runSuite5LiveRecoveryAndSustained(hostProfile, modelCatalog, csvPath);
  } else if (suiteArg === "grade-all") {
    await gradeUngradedRecords();
  }
}

await main();
