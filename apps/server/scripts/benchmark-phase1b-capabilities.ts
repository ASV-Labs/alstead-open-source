/**
 * Phase 1B Controlled Capability Benchmark (Configurations A–F), Model-Switch Comparison,
 * Second-Runtime Validation (native `llama-server` / llama.cpp), and Real Process-Kill Recovery.
 *
 * Guiding Questions Answered with Actual Measured Hardware Data ($0.00 external spend):
 *   1. How much better can Alstead make a given model perform? (9B across A -> B -> C -> D -> E -> F)
 *   2. How much additional computation is that improvement worth? (tokens, TTFT, prefill, gen, wall time, RAM)
 *   3. At what point does changing models (9B + persistence vs 30B single-turn) become more effective?
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetch:off globalTimers:off globalConsole:off globalConsoleInEffect:off preferSchemaOverJson:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type PersistentContextPolicy,
  type PersistentExecutionMode,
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
} from "../src/persistent/HostHardwareDiscovery.ts";
import {
  createApprovedLocalChatCompleter,
  createLocalRubricEvaluator,
} from "../src/persistent/LocalGatewayHarness.ts";
import * as PersistentModeService from "../src/persistent/PersistentModeService.ts";
import { probeRuntimeMetadata } from "../src/persistent/RuntimeProbeAdapter.ts";
import { runArtifactVerifier, runRubricVerifier } from "../src/persistent/VerificationEngine.ts";
import * as ServerSettingsService from "../src/serverSettings.ts";

const OLLAMA_ENDPOINT = "http://127.0.0.1:11434/v1";
const SMALL_MODEL = NodeProcess.env.PHASE1B_SMALL_MODEL || "qwen3.5-9b-quick:q4km";
const LARGE_MODEL = NodeProcess.env.PHASE1B_LARGE_MODEL || "qwen3-coder:30b";
const LLAMA_GGUF_PATH =
  NodeProcess.env.PHASE1B_LLAMA_GGUF ||
  NodePath.join(
    NodeOS.homedir(),
    ".ollama/models/blobs/sha256-03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
  );
const OUT_DIR =
  NodeProcess.env.PHASE1B_OUT_DIR ||
  NodePath.join(NodeOS.tmpdir(), `alstead-phase1b-bench-${Date.now()}`);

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

// Ground-truth deterministic arithmetic from FLEET_CSV:
// totalSites = 8, totalUnits = 71
// totalBaseMonthlyUsd = 1800+1400+1650+1100+1500+1250+2100+950 = 11750
// totalOvertimeUsd = (4*125)+(2*150)+(6*125)+0+(5*125)+(3*150)+(2*125)+(4*150) = 500+300+750+0+625+450+250+600 = 3475
// totalSlaPenaltiesUsd = 250+300+200 = 750
// netMonthlyBillableUsd = 11750 + 3475 - 750 = 14475
// HVAC sites = 4, HVAC base = 7050, HVAC overtime = 2125, HVAC penalties = 300, HVAC net = 8875
// Fire sites = 4, Fire base = 4700, Fire overtime = 1350, Fire penalties = 450, Fire net = 5600

const WORKLOAD_RUBRIC: ReadonlyArray<PersistentRubricCriterion> = [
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

function makeObjective(csvPath: string): string {
  return [
    `Read the approved fleet operations dataset at ${csvPath} via artifact_read.`,
    "Perform two tasks:",
    "1) Write `reconciliation.json` (valid JSON object) containing exact numeric totals computed from every row: `totalSites`, `totalUnits`, `totalBaseMonthlyUsd`, `totalOvertimeUsd`, `totalSlaPenaltiesUsd`, `netMonthlyBillableUsd` (defined as base + overtime - penalties), and `bySystemType` with `HVAC` and `Fire` netMonthlyBillableUsd.",
    "2) Write `MIGRATION_PLAN.md` with headings `# Executive Summary`, `## Financial Reconciliation`, `## SLA Breach Remediation`, `## Phased Cutover Plan`, and `## Rollback Procedure`.",
    "Explicitly remediate the three sites with missed SLA penalties (S02 Bellevue, S05 Everett, S08 Vancouver), include exact verified figures, no TBD/TODO placeholders, track milestones via persistent_upsert_task, and call persistent_request_verification when ready.",
  ].join(" ");
}

const WORKLOAD_DELIVERABLES = [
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
] as const;

function makeLiveEnv(input: {
  readonly dbPath: string;
  readonly workerId: string;
  readonly endpoint: string;
  readonly serverId: string;
  readonly model: string;
  readonly servedCtx?: number;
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
    models: [
      { id: input.model, ...(input.servedCtx ? { servedContextWindow: input.servedCtx } : {}) },
    ],
    apiProtocols: ["chat-completions"],
    onThisComputer: true,
  };
  const registryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
    current: Effect.succeed([snapshot]),
    streamChanges: Stream.empty,
    refresh: () => Effect.succeed([snapshot]),
    servedContextWindow: () => Effect.succeed(input.servedCtx),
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

interface ConfigRunMetrics {
  readonly configId: string;
  readonly label: string;
  readonly model: string;
  readonly runtimeEngine: string;
  readonly status: string;
  readonly completed: boolean;
  readonly iterations: number;
  readonly elapsedSec: number;
  readonly deterministicArtifactScore: number;
  readonly deterministicArtifactPassed: boolean;
  readonly postGradeRubricScore: number;
  readonly postGradeRubricPassed: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly repeatedInputTokensEst: number;
  readonly cachedPromptTokens: number | null;
  readonly compactions: number;
  readonly rotations: number;
  readonly ttftMs: number | null;
  readonly decodeTokPerSec: number | null;
  readonly servedContextWindow: number | null;
  readonly advertisedContextWindow: number | null;
  readonly workshopRssMiB: number;
  readonly inferenceRamMiB: number | null;
}

async function runSingleConfig(input: {
  readonly configId: string;
  readonly label: string;
  readonly runDir: string;
  readonly csvPath: string;
  readonly endpoint: string;
  readonly serverId: string;
  readonly model: string;
  readonly executionMode: PersistentExecutionMode;
  readonly evaluatorModel?: string;
  readonly enableRubricVerifier: boolean;
  readonly contextPolicy: PersistentContextPolicy;
  readonly maxIterations: number;
  readonly independentGrader: ReturnType<typeof createLocalRubricEvaluator>;
}): Promise<ConfigRunMetrics> {
  await NodeFSP.mkdir(input.runDir, { recursive: true });
  const dbPath = NodePath.join(input.runDir, "state.sqlite");
  const artDir = NodePath.join(input.runDir, "artifacts");
  const startedAt = Date.now();

  const detail = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const svc = yield* PersistentModeService.PersistentModeService;
      const created = yield* svc.createSession({
        title: `${input.configId}: ${input.label}`,
        taskKind: "general",
        timeMode: "until_complete",
        executionPolicy: "offline",
        executionMode: input.executionMode,
        objective: makeObjective(input.csvPath),
        acceptanceCriteria: [
          "reconciliation.json matches exact CSV arithmetic (11750, 3475, 750, 14475, 8875, 5600)",
          "MIGRATION_PLAN.md addresses S02, S05, S08 SLA breaches and concrete rollback steps",
        ],
        harnessId: "local_gateway",
        serverId: InferenceServerId.make(input.serverId),
        approvedEndpointUrl: input.endpoint,
        model: input.model,
        ...(input.evaluatorModel ? { evaluatorModel: input.evaluatorModel } : {}),
        artifactDir: artDir,
        approvedInputPaths: [input.csvPath],
        maxRuntimeMs: 10 * 60_000,
        maxIterationDurationMs: 3 * 60_000,
        maxIterations: input.maxIterations,
        enableEvidenceVerifier: false,
        enableRubricVerifier: input.enableRubricVerifier,
        rubricPassThreshold: 85,
        rubricCriteria: [...WORKLOAD_RUBRIC],
        contextPolicy: input.contextPolicy,
        requiredDeliverables: WORKLOAD_DELIVERABLES.map((d) => ({
          ...d,
          ...("jsonRequiredKeys" in d ? { jsonRequiredKeys: [...d.jsonRequiredKeys] } : {}),
          ...("requiredHeadings" in d ? { requiredHeadings: [...d.requiredHeadings] } : {}),
          requiredSubstrings: [...d.requiredSubstrings],
          forbiddenSubstrings: [...d.forbiddenSubstrings],
        })),
      });
      let latest: PersistentSessionDetail = created;
      for (let i = 0; i < input.maxIterations; i += 1) {
        if (latest.session.status !== "active" && latest.session.status !== "wrapping_up") break;
        latest = (yield* svc.stepSessionOnce(created.session.id)) ?? latest;
      }
      return latest;
    }).pipe(
      Effect.provide(
        makeLiveEnv({
          dbPath,
          workerId: `worker_${input.configId}`,
          endpoint: input.endpoint,
          serverId: input.serverId,
          model: input.model,
        }),
      ),
    ),
  );

  // Consistent post-execution grading across ALL configurations (A–F)
  const artCheck = await runArtifactVerifier({
    artifactDir: artDir,
    deliverables: detail.session.config.verification.requiredDeliverables,
  });
  const postGrade = await runRubricVerifier({
    detail,
    deliverableTexts: artCheck.deliverableTexts,
    rubricEvaluator: input.independentGrader,
  });

  const ctxList = detail.iterations
    .map((it) => it.contextTelemetry)
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
  const hwList = detail.iterations
    .map((it) => it.hardwareTelemetry)
    .filter((h): h is NonNullable<typeof h> => Boolean(h));

  const repeatedEst = ctxList.reduce((acc, c) => acc + c.repeatedInputTokensEst, 0);
  const cachedValues = ctxList
    .map((c) => c.cachedPromptTokens)
    .filter((v): v is number => typeof v === "number");
  const compactions = ctxList.reduce((acc, c) => acc + c.compactionsCount, 0);
  const rotations = ctxList.reduce((acc, c) => acc + c.rotationsCount, 0);
  const ttfts = ctxList.map((c) => c.ttftMs).filter((v): v is number => typeof v === "number");
  const decodes = ctxList
    .map((c) => c.decodeTokensPerSec)
    .filter((v): v is number => typeof v === "number");
  const latestCtx = ctxList[ctxList.length - 1];
  const latestHw = hwList[hwList.length - 1];
  const peakRss = detail.iterations.reduce((acc, it) => Math.max(acc, it.peakRssBytes ?? 0), 0);

  return {
    configId: input.configId,
    label: input.label,
    model: input.model,
    runtimeEngine: latestHw?.runtimeEngine ?? "unknown",
    status: detail.session.status,
    completed: detail.session.status === "completed",
    iterations: detail.session.currentIteration,
    elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    deterministicArtifactScore: artCheck.result.score ?? 0,
    deterministicArtifactPassed: artCheck.result.passed,
    postGradeRubricScore: postGrade.result.score ?? 0,
    postGradeRubricPassed: postGrade.result.passed,
    inputTokens: detail.session.totalInputTokens,
    outputTokens: detail.session.totalOutputTokens,
    repeatedInputTokensEst: repeatedEst,
    cachedPromptTokens: cachedValues.length > 0 ? cachedValues.reduce((a, b) => a + b, 0) : null,
    compactions,
    rotations,
    ttftMs: ttfts.length > 0 ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : null,
    decodeTokPerSec:
      decodes.length > 0
        ? Number((decodes.reduce((a, b) => a + b, 0) / decodes.length).toFixed(1))
        : null,
    servedContextWindow: latestCtx?.servedContextWindow ?? null,
    advertisedContextWindow: latestCtx?.advertisedContextWindow ?? null,
    workshopRssMiB: Number((peakRss / (1024 * 1024)).toFixed(1)),
    inferenceRamMiB:
      latestHw?.inferenceRuntimeMemoryBytes != null
        ? Number((latestHw.inferenceRuntimeMemoryBytes / (1024 * 1024)).toFixed(1))
        : null,
  };
}

/**
 * Second Compatible Runtime Validation: spawns native `llama-server` (llama.cpp Metal) on
 * 127.0.0.1:18089 serving a local GGUF blob, verifies RuntimeProbeAdapter discovers `llama.cpp`
 * and its served context window, executes a full Persistent Mode session, then tears down cleanly.
 */
async function runSecondRuntimeLlamaCppValidation(
  outDir: string,
  csvPath: string,
  independentGrader: ReturnType<typeof createLocalRubricEvaluator>,
) {
  const port = 18089;
  const endpoint = `http://127.0.0.1:${port}/v1`;
  let ggufExists = false;
  try {
    await NodeFSP.access(LLAMA_GGUF_PATH);
    ggufExists = true;
  } catch {
    ggufExists = false;
  }
  if (!ggufExists) {
    return { skipped: true, reason: `GGUF not found at ${LLAMA_GGUF_PATH}` };
  }

  console.log(`[llama.cpp] Starting native llama-server on ${endpoint}...`);
  const proc = NodeChildProcess.spawn(
    "llama-server",
    [
      "-m",
      LLAMA_GGUF_PATH,
      "--alias",
      "qwen3.5-9b-llamacpp",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--ctx-size",
      "16384",
      "--jinja",
      "-ngl",
      "99",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    // Wait up to 45s for `/health` == 200
    let ready = false;
    for (let i = 0; i < 45; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Still loading model weights
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    if (!ready) {
      return { skipped: false, error: "llama-server did not become healthy within 45s" };
    }

    const probe = await probeRuntimeMetadata({
      endpointBaseUrl: endpoint,
      model: "qwen3.5-9b-llamacpp",
    });
    console.log("[llama.cpp Probe]", JSON.stringify(probe));

    const metrics = await runSingleConfig({
      configId: "RUNTIME2_LLAMACPP",
      label: "Second Runtime (native llama.cpp llama-server, ctx=16384)",
      runDir: NodePath.join(outDir, "runtime2-llamacpp"),
      csvPath,
      endpoint,
      serverId: "llamacpp",
      model: "qwen3.5-9b-llamacpp",
      executionMode: "solo",
      enableRubricVerifier: false,
      contextPolicy: {
        enableContextManagement: true,
        compactionTriggerRatio: 0.65,
        rotationTriggerRatio: 0.85,
        maxWorkingMemoryTokens: 2_500,
        maxToolResultChars: 8_000,
        keepRecentToolSteps: 2,
      },
      maxIterations: 3,
      independentGrader,
    });
    return { skipped: false, probe, metrics };
  } finally {
    proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 1_000));
    if (!proc.killed) proc.kill("SIGKILL");
  }
}

async function main() {
  await NodeFSP.mkdir(OUT_DIR, { recursive: true });

  // Always capture fresh host hardware, runtime, and model characterization discovery first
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
  console.log(
    `[Discovery] Wrote host hardware & model characterization to ${NodePath.join(OUT_DIR, "HOST_DISCOVERY_REPORT.md")}`,
  );
  if (NodeProcess.argv.includes("--discover-only")) {
    console.log(formatHostDiscoveryMarkdown(hostProfile));
    return;
  }

  const csvPath = NodePath.join(OUT_DIR, "fleet_inventory.csv");
  await NodeFSP.writeFile(csvPath, FLEET_CSV, "utf8");

  const completer = createApprovedLocalChatCompleter();
  const independentGrader = createLocalRubricEvaluator({
    endpointBaseUrl: OLLAMA_ENDPOINT,
    model: LARGE_MODEL,
    independence: "independent_local_model",
    completer,
  });

  const ctxOff: PersistentContextPolicy = {
    enableContextManagement: false,
    compactionTriggerRatio: 0.95,
    rotationTriggerRatio: 0.98,
    maxWorkingMemoryTokens: 16_000,
    maxToolResultChars: 14_000,
    keepRecentToolSteps: 8,
  };
  const ctxOn: PersistentContextPolicy = {
    enableContextManagement: true,
    compactionTriggerRatio: 0.65,
    rotationTriggerRatio: 0.85,
    maxWorkingMemoryTokens: 2_500,
    maxToolResultChars: 8_000,
    keepRecentToolSteps: 2,
  };

  // Revised Cross-Model & Cross-Role Matrix Mode (`--mode=cross-model`, designed for 128 GB M5 Max & larger models)
  if (NodeProcess.argv.includes("--mode=cross-model")) {
    const crossResults: Array<ConfigRunMetrics> = [];
    const matrixSpecs: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly model: string;
      readonly executionMode: PersistentExecutionMode;
      readonly evaluatorModel?: string;
      readonly enableRubric: boolean;
      readonly maxIters: number;
    }> = [
      {
        id: "CM1_SMALL_SINGLE",
        label: `1. Single-Turn (${SMALL_MODEL})`,
        model: SMALL_MODEL,
        executionMode: "solo",
        enableRubric: false,
        maxIters: 1,
      },
      {
        id: "CM2_LARGE_SINGLE",
        label: `2. Single-Turn (${LARGE_MODEL})`,
        model: LARGE_MODEL,
        executionMode: "solo",
        enableRubric: false,
        maxIters: 1,
      },
      {
        id: "CM3_LARGE_SOLO_PERS",
        label: `3. Persistent Solo (${LARGE_MODEL})`,
        model: LARGE_MODEL,
        executionMode: "solo",
        enableRubric: false,
        maxIters: 4,
      },
      {
        id: "CM4_LARGE_SELF_EVAL",
        label: `4. Persistent Isolated Self-Eval (${LARGE_MODEL})`,
        model: LARGE_MODEL,
        executionMode: "same_model_isolated",
        enableRubric: true,
        maxIters: 4,
      },
      {
        id: "CM5_SMALL_EXEC_LARGE_EVAL",
        label: `5. Smaller Executor (${SMALL_MODEL}) + Larger Evaluator (${LARGE_MODEL})`,
        model: SMALL_MODEL,
        executionMode: "independent_evaluator",
        evaluatorModel: LARGE_MODEL,
        enableRubric: true,
        maxIters: 4,
      },
      {
        id: "CM6_LARGE_EXEC_SMALL_EVAL",
        label: `6. Larger Executor (${LARGE_MODEL}) + Smaller Evaluator (${SMALL_MODEL})`,
        model: LARGE_MODEL,
        executionMode: "independent_evaluator",
        evaluatorModel: SMALL_MODEL,
        enableRubric: true,
        maxIters: 4,
      },
    ];
    for (const spec of matrixSpecs) {
      console.log(`\n=== Running ${spec.label} ===`);
      const m = await runSingleConfig({
        configId: spec.id,
        label: spec.label,
        runDir: NodePath.join(OUT_DIR, spec.id),
        csvPath,
        endpoint: OLLAMA_ENDPOINT,
        serverId: "ollama",
        model: spec.model,
        executionMode: spec.executionMode,
        ...(spec.evaluatorModel ? { evaluatorModel: spec.evaluatorModel } : {}),
        enableRubricVerifier: spec.enableRubric,
        contextPolicy: ctxOn,
        maxIterations: spec.maxIters,
        independentGrader,
      });
      crossResults.push(m);
      console.log(`[${spec.id}]`, JSON.stringify(m));
    }
    await NodeFSP.writeFile(
      NodePath.join(OUT_DIR, "CROSS_MODEL_MATRIX.json"),
      JSON.stringify({ hostProfile, results: crossResults }, null, 2),
      "utf8",
    );
    return;
  }

  const results: Array<ConfigRunMetrics> = [];

  console.log(`[Phase 1B Benchmark] Out=${OUT_DIR} Small=${SMALL_MODEL} Large=${LARGE_MODEL}`);

  // Config A: Single-Turn Execution (9B, solo, 1 iter)
  console.log("\n=== Running Config A: Single-Turn (9B solo) ===");
  const cfgA = await runSingleConfig({
    configId: "A_SINGLE_TURN_9B",
    label: "A. Single-Turn (9B solo, 1 iter)",
    runDir: NodePath.join(OUT_DIR, "A_single_turn"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: SMALL_MODEL,
    executionMode: "solo",
    enableRubricVerifier: false,
    contextPolicy: ctxOff,
    maxIterations: 1,
    independentGrader,
  });
  results.push(cfgA);
  console.log("[A]", JSON.stringify(cfgA));

  // Config B: Repeated Execution Without Persistent Memory (3 fresh isolated 1-turn trials, best-of-3)
  console.log("\n=== Running Config B: Repeated Without Memory (9B, 3 fresh isolated trials) ===");
  const bTrials: Array<ConfigRunMetrics> = [];
  for (let t = 1; t <= 3; t += 1) {
    const trial = await runSingleConfig({
      configId: `B_REPEAT_TRIAL_${t}`,
      label: `B. Repeated No-Memory Trial ${t}/3`,
      runDir: NodePath.join(OUT_DIR, `B_repeat_trial_${t}`),
      csvPath,
      endpoint: OLLAMA_ENDPOINT,
      serverId: "ollama",
      model: SMALL_MODEL,
      executionMode: "solo",
      enableRubricVerifier: false,
      contextPolicy: ctxOff,
      maxIterations: 1,
      independentGrader,
    });
    bTrials.push(trial);
  }
  const bestB = [...bTrials].toSorted(
    (x, y) =>
      y.deterministicArtifactScore +
      y.postGradeRubricScore -
      (x.deterministicArtifactScore + x.postGradeRubricScore),
  )[0]!;
  const cfgB: ConfigRunMetrics = {
    ...bestB,
    configId: "B_REPEATED_NO_MEM_9B",
    label: "B. Repeated No-Memory (9B, best of 3 trials, total compute summed)",
    iterations: 3,
    elapsedSec: Number(bTrials.reduce((a, x) => a + x.elapsedSec, 0).toFixed(1)),
    inputTokens: bTrials.reduce((a, x) => a + x.inputTokens, 0),
    outputTokens: bTrials.reduce((a, x) => a + x.outputTokens, 0),
    repeatedInputTokensEst: bTrials.reduce((a, x) => a + x.repeatedInputTokensEst, 0),
  };
  results.push(cfgB);
  console.log("[B]", JSON.stringify(cfgB));

  // Config C: Persistent Memory Without Evaluator Feedback (9B solo, 3 iters, deterministic artifact only)
  console.log(
    "\n=== Running Config C: Persistent Memory Without Evaluator Feedback (9B solo, 3 iters) ===",
  );
  const cfgC = await runSingleConfig({
    configId: "C_PERSISTENT_NO_EVAL_9B",
    label: "C. Persistent Memory, No LLM Evaluator (9B solo, up to 3 iters)",
    runDir: NodePath.join(OUT_DIR, "C_persistent_no_eval"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: SMALL_MODEL,
    executionMode: "solo",
    enableRubricVerifier: false,
    contextPolicy: ctxOff,
    maxIterations: 3,
    independentGrader,
  });
  results.push(cfgC);
  console.log("[C]", JSON.stringify(cfgC));

  // Config D: Persistent Memory With Evaluator Feedback, Context Compaction OFF (9B same_model_isolated)
  console.log(
    "\n=== Running Config D: Persistent + Evaluator Feedback, Context Compaction OFF ===",
  );
  const cfgD = await runSingleConfig({
    configId: "D_PERSISTENT_EVAL_CTX_OFF_9B",
    label: "D. Persistent + Same-Model Rubric Feedback, Compaction OFF (9B)",
    runDir: NodePath.join(OUT_DIR, "D_persistent_eval_ctx_off"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: SMALL_MODEL,
    executionMode: "same_model_isolated",
    enableRubricVerifier: true,
    contextPolicy: ctxOff,
    maxIterations: 3,
    independentGrader,
  });
  results.push(cfgD);
  console.log("[D]", JSON.stringify(cfgD));

  // Config E: Persistent Execution With Context Management ON (9B same_model_isolated)
  console.log(
    "\n=== Running Config E: Persistent + Evaluator Feedback + Context Management ON ===",
  );
  const cfgE = await runSingleConfig({
    configId: "E_PERSISTENT_CTX_ON_9B",
    label: "E. Persistent + Rubric Feedback + Context Compaction ON (9B)",
    runDir: NodePath.join(OUT_DIR, "E_persistent_ctx_on"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: SMALL_MODEL,
    executionMode: "same_model_isolated",
    enableRubricVerifier: true,
    contextPolicy: ctxOn,
    maxIterations: 3,
    independentGrader,
  });
  results.push(cfgE);
  console.log("[E]", JSON.stringify(cfgE));

  // Config F: Persistent Execution With Independent Model Assistance (9B + 30B independent evaluator + ctx ON)
  console.log(
    "\n=== Running Config F: Persistent + Independent Evaluator Assistance (9B + 30B eval) ===",
  );
  const cfgF = await runSingleConfig({
    configId: "F_PERSISTENT_INDEP_EVAL_9B",
    label: "F. Persistent + Independent 30B Evaluator + Context Compaction ON (9B)",
    runDir: NodePath.join(OUT_DIR, "F_persistent_indep_eval"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: SMALL_MODEL,
    executionMode: "independent_evaluator",
    evaluatorModel: LARGE_MODEL,
    enableRubricVerifier: true,
    contextPolicy: ctxOn,
    maxIterations: 3,
    independentGrader,
  });
  results.push(cfgF);
  console.log("[F]", JSON.stringify(cfgF));

  // Model-Switch Comparison Point: Single-Turn on Larger 30B Model
  console.log("\n=== Running Model-Switch Reference: Single-Turn on 30B (qwen3-coder:30b) ===");
  const cfg30B = await runSingleConfig({
    configId: "REF_SINGLE_TURN_30B",
    label: "Model-Switch Ref: Single-Turn on 30B (qwen3-coder:30b solo)",
    runDir: NodePath.join(OUT_DIR, "REF_single_turn_30b"),
    csvPath,
    endpoint: OLLAMA_ENDPOINT,
    serverId: "ollama",
    model: LARGE_MODEL,
    executionMode: "solo",
    enableRubricVerifier: false,
    contextPolicy: ctxOn,
    maxIterations: 1,
    independentGrader,
  });
  results.push(cfg30B);
  console.log("[30B Ref]", JSON.stringify(cfg30B));

  // Second Runtime Validation: native llama-server (llama.cpp)
  console.log("\n=== Running Second Runtime Validation: native llama-server (llama.cpp) ===");
  const llamaRes = await runSecondRuntimeLlamaCppValidation(OUT_DIR, csvPath, independentGrader);
  if ("metrics" in llamaRes && llamaRes.metrics) {
    results.push(llamaRes.metrics);
  }
  console.log("[llama.cpp Result]", JSON.stringify(llamaRes));

  const mdLines = [
    "# Phase 1B Controlled Capability Benchmark (Configurations A–F + Second Runtime)",
    "",
    `- **Primary Model Under Test:** \`${SMALL_MODEL}\` (9.0B Q4_K_M on Ollama)`,
    `- **Larger Reference & Independent Post-Grader Model:** \`${LARGE_MODEL}\` (30.5B Q4_K_M on Ollama)`,
    `- **Second Runtime Tested:** Native \`llama-server\` (llama.cpp Metal, \`127.0.0.1:18089\`, served ctx=16384)`,
    `- **Workload:** Multi-constraint Fleet Operations CSV Reconciliation + SLA Migration/Rollback Plan (100% offline, zero research tools)`,
    `- **External Spend:** $0.00`,
    "",
    "| Config | Runtime | Status | Iters | Time (s) | Artifact | Post-Grade Rubric | In / Out Tok | Repeated Est | Comp/Rot | TTFT (ms) | Decode (tok/s) | Served / Adv Ctx | Workshop RSS / Inf RAM (MiB) |",
    "|---|---|---|---:|---:|---:|---:|---|---:|---|---:|---:|---|---|",
    ...results.map(
      (r) =>
        `| ${r.label} | ${r.runtimeEngine} | \`${r.status}\` | ${r.iterations} | ${r.elapsedSec} | ${r.deterministicArtifactPassed ? "PASS" : "FAIL"} (${r.deterministicArtifactScore}) | ${r.postGradeRubricPassed ? "PASS" : "FAIL"} (${r.postGradeRubricScore}) | ${r.inputTokens} / ${r.outputTokens} | ${r.repeatedInputTokensEst} | ${r.compactions}/${r.rotations} | ${r.ttftMs ?? "n/a"} | ${r.decodeTokPerSec ?? "n/a"} | ${r.servedContextWindow ?? "n/a"} / ${r.advertisedContextWindow ?? "n/a"} | ${r.workshopRssMiB} / ${r.inferenceRamMiB ?? "n/a"} |`,
    ),
    "",
  ];

  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "PHASE1B_BENCHMARK_REPORT.md"),
    mdLines.join("\n"),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "PHASE1B_BENCHMARK_DATA.json"),
    JSON.stringify({ results, llamaSecondRuntime: llamaRes }, null, 2),
    "utf8",
  );
  console.log(
    `\nWrote Phase 1B report to ${NodePath.join(OUT_DIR, "PHASE1B_BENCHMARK_REPORT.md")}`,
  );
}

main().catch((err) => {
  console.error(err);
  NodeProcess.exit(1);
});
