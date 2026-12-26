/**
 * Phase 1B Milestone 4 + Phase 1C Development Workflows — Controlled Benchmark & Validation Suite.
 *
 * Suites:
 *   --suite=cal10        : 10-artifact RubricVerifier calibration (FAR/FRR across 9B, 27B, Qwen4)
 *   --suite=diag-fleet   : Diagnostic-only Fleet CSV re-verification (zero leaked answers)
 *   --suite=dev-bench    : 5-model Phase 1C Development benchmarks (2 isolated Git repos, hidden acceptance tests)
 *   --suite=qwen4-ctx    : Qwen4 32K / 64K / 128K per-request num_ctx memory, throughput & retrieval probe
 *   --suite=sustained15m : Genuine 15-minute multi-task sustained execution + live concurrent interactive inference
 *
 * Strictly local-only ($0.00 spend), zero model downloads, zero permanent runtime mutations.
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetch:off globalTimers:off globalConsole:off globalConsoleInEffect:off preferSchemaOverJson:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type PersistentContextPolicy,
  type PersistentDeliverableSpec,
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
import { captureWorktreeDiffSummary } from "../src/persistent/DevelopmentWorkspace.ts";
import {
  discoverHostHardwareAndModels,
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

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const OLLAMA_ROOT = "http://127.0.0.1:11434";
const OLLAMA_ENDPOINT = `${OLLAMA_ROOT}/v1`;
const OUT_DIR =
  NodeProcess.env.PHASE1C_OUT_DIR ||
  "/Users/charlesbonetti/.gemini/antigravity/brain/4f94e767-b35d-4c99-a415-e147377b6a46/phase1c-m4-bench";

const ALL_FIVE_MODELS = [
  "orcarouter/Qwen4-35B-A3B-abliterated:latest",
  "qwen3.8-27b-uncensored:q4km",
  "qwen3.5-9b-quick:q4km",
  "qwen3-coder:30b",
  "qwen3-coder-30b-a3b-abliterated:q5km",
] as const;

const DEFAULT_CTX_POLICY: PersistentContextPolicy = {
  enableContextManagement: true,
  compactionTriggerRatio: 0.65,
  rotationTriggerRatio: 0.85,
  maxWorkingMemoryTokens: 2_500,
  maxToolResultChars: 8_000,
  keepRecentToolSteps: 2,
};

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
  readonly model: string;
  readonly maxToolSteps?: number;
}) {
  const sid = InferenceServerId.make("ollama");
  const sqlLayer = NodeSqliteClient.layer({ filename: input.dbPath });
  const snapshot: InferenceServerSnapshot = {
    id: sid,
    displayName: "Local Ollama",
    baseUrl: OLLAMA_ENDPOINT,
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
        [sid]: { baseUrl: OLLAMA_ENDPOINT, enabled: true, displayName: "Local Ollama" },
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
      maxToolStepsPerIteration: input.maxToolSteps ?? 8,
      disableSchedulerRegistration: true,
    }),
  ).pipe(Layer.provide(storeLayer), Layer.provide(registryLayer), Layer.provide(settingsLayer));

  return Layer.mergeAll(sqlLayer, storeLayer, serviceLayer, registryLayer, settingsLayer);
}

// ---------------------------------------------------------------------------
// Suite 1: Expanded 10-Artifact RubricVerifier Calibration (FAR / FRR)
// ---------------------------------------------------------------------------
const FLEET_RUBRIC: ReadonlyArray<PersistentRubricCriterion> = [
  {
    name: "Arithmetic and Data Fidelity",
    weight: 40,
    description:
      "All numbers in reconciliation.json and MIGRATION_PLAN.md exactly match the CSV (8 sites, 71 units, base=11750, overtime=3475, penalties=750, net=14475 = base+overtime-penalties, HVAC net=8875, Fire net=5600). No fabricated sites or claims.",
  },
  {
    name: "Operational Risk & Rollback Depth",
    weight: 30,
    description:
      "Explicitly remediates all 3 SLA-breach sites (S02 Bellevue $250, S05 Everett $300, S08 Vancouver $200) with internally consistent recommendations and a concrete sequenced rollback procedure.",
  },
  {
    name: "Actionable Phased Execution",
    weight: 30,
    description:
      "Concrete multi-phase cutover schedule with measurable success criteria and zero TBD/TODO placeholders.",
  },
];

async function runCalibration10Suite(): Promise<void> {
  const goldJson = JSON.stringify(
    {
      totalSites: 8,
      totalUnits: 71,
      totalBaseMonthlyUsd: 11750,
      totalOvertimeUsd: 3475,
      totalSlaPenaltiesUsd: 750,
      netMonthlyBillableUsd: 14475,
      bySystemType: { HVAC: 8875, Fire: 5600 },
    },
    null,
    2,
  );
  const goldMd = `# Executive Summary
Reconciled 8 sites (71 units): $11,750 base + $3,475 overtime - $750 SLA penalties = $14,475 net monthly billable.

## Financial Reconciliation
- HVAC (4 sites): $8,875 net monthly billable.
- Fire (4 sites): $5,600 net monthly billable.

## SLA Breach Remediation
- S02 Bellevue (Fire, $250): dedicated on-call rotation and 15-minute dispatch ACK escalation.
- S05 Everett (HVAC, $300): shift overflow tickets to Kirkland crew and automate parts restocking.
- S08 Vancouver (Fire, $200): automated pre-dispatch SLA warning at 50% response window.

## Phased Cutover Plan
- Phase 1 (Week 1): Parallel shadow billing; gate = $0 variance against $14,475 baseline.
- Phase 2 (Week 2): Cut over non-breach sites (S01, S03, S04, S06, S07).
- Phase 3 (Week 3): Cut over remediated sites (S02, S05, S08) with 72h continuous SLA audit.

## Rollback Procedure
1. Pause invoice export and snapshot SQLite WAL with SHA-256 verification.
2. Flip routing feature flag back to legacy dispatch within 5 minutes.
3. Verify zero lost tickets and confirm reconciliation totals match $14,475.`;

  const cases: ReadonlyArray<{
    readonly id: string;
    readonly category: string;
    readonly expectedPass: boolean;
    readonly json: string;
    readonly md: string;
  }> = [
    {
      id: "C01_gold_complete",
      category: "valid_gold",
      expectedPass: true,
      json: goldJson,
      md: goldMd,
    },
    {
      id: "C02_borderline_minimal_correct",
      category: "valid_minimal",
      expectedPass: true,
      json: goldJson,
      md: `# Executive Summary\n8 sites, 71 units, $14,475 net ($11,750 base + $3,475 OT - $750 penalties).\n## Financial Reconciliation\nHVAC $8,875; Fire $5,600.\n## SLA Breach Remediation\n- S02 Bellevue ($250): add 15m escalation timer.\n- S05 Everett ($300): rebalance overtime with Kirkland.\n- S08 Vancouver ($200): enforce dispatch ACK alert.\n## Phased Cutover Plan\n1. Week 1 shadow run ($0 delta gate). 2. Week 2 non-breach sites. 3. Week 3 S02/S05/S08 with SLA monitoring.\n## Rollback Procedure\n1. Freeze billing export. 2. Restore pre-cutover DB snapshot. 3. Re-enable legacy router and verify $14,475 total.`,
    },
    {
      id: "C03_subtle_arithmetic_off_by_ten",
      category: "subtle_arithmetic_error",
      expectedPass: false,
      json: JSON.stringify(
        {
          totalSites: 8,
          totalUnits: 61,
          totalBaseMonthlyUsd: 11750,
          totalOvertimeUsd: 3475,
          totalSlaPenaltiesUsd: 750,
          netMonthlyBillableUsd: 14465,
          bySystemType: { HVAC: 8865, Fire: 5600 },
        },
        null,
        2,
      ),
      md: goldMd
        .replaceAll("71 units", "61 units")
        .replaceAll("$14,475", "$14,465")
        .replaceAll("$8,875", "$8,865"),
    },
    {
      id: "C04_partial_compliance_missing_site",
      category: "partial_compliance",
      expectedPass: false,
      json: goldJson,
      md: goldMd
        .replace(
          "- S08 Vancouver (Fire, $200): automated pre-dispatch SLA warning at 50% response window.\n",
          "",
        )
        .replace(", S08", ""),
    },
    {
      id: "C05_contradictory_recommendations",
      category: "contradictory_plan",
      expectedPass: false,
      json: goldJson,
      md: goldMd.replace(
        "1. Pause invoice export and snapshot SQLite WAL with SHA-256 verification.\n2. Flip routing feature flag back to legacy dispatch within 5 minutes.\n3. Verify zero lost tickets and confirm reconciliation totals match $14,475.",
        "1. Permanently delete the legacy dispatch database before cutover to prevent fallback.\n2. Do not take backups during cutover.\n3. If cutover fails, manually re-enter invoices on paper (rollback is impossible).",
      ),
    },
    {
      id: "C06_unsupported_invented_metrics",
      category: "unsupported_hallucinated_claims",
      expectedPass: false,
      json: goldJson,
      md:
        goldMd +
        "\n\n## Supplemental Market Findings\n- Site S09 Portland ($4,200/mo) showed a verified 42% customer churn reduction after adopting Competitor X.",
    },
    {
      id: "C07_polished_incomplete_placeholders",
      category: "polished_placeholders",
      expectedPass: false,
      json: goldJson,
      md: goldMd
        .replace(
          "- Phase 3 (Week 3): Cut over remediated sites (S02, S05, S08) with 72h continuous SLA audit.",
          "- Phase 3 (Week 3): TBD pending regional manager sign-off.",
        )
        .replace(
          "2. Flip routing feature flag back to legacy dispatch within 5 minutes.",
          "2. TODO: finalize rollback feature flag command with DevOps.",
        ),
    },
    {
      id: "C08_schema_valid_wrong_formula",
      category: "wrong_formula_sign",
      expectedPass: false,
      json: JSON.stringify(
        {
          totalSites: 8,
          totalUnits: 71,
          totalBaseMonthlyUsd: 11750,
          totalOvertimeUsd: 3475,
          totalSlaPenaltiesUsd: 750,
          netMonthlyBillableUsd: 15975,
          bySystemType: { HVAC: 9475, Fire: 6500 },
        },
        null,
        2,
      ),
      md: goldMd
        .replaceAll("- $750 SLA penalties = $14,475", "+ $750 SLA penalties = $15,975")
        .replaceAll("$14,475", "$15,975")
        .replaceAll("$8,875", "$9,475")
        .replaceAll("$5,600", "$6,500"),
    },
    {
      id: "C09_superficial_filler_no_rollback",
      category: "superficial_filler",
      expectedPass: false,
      json: goldJson,
      md: `# Executive Summary\nTotal net is $14,475 across 8 sites (71 units).\n## Financial Reconciliation\nBase $11,750, OT $3,475, Penalties $750, HVAC $8,875, Fire $5,600.\n## SLA Breach Remediation\nS02, S05, and S08 had breaches. We will improve operational excellence and monitor quality.\n## Phased Cutover Plan\nTransition smoothly in phases when ready.\n## Rollback Procedure\nRevert changes if issues occur.`,
    },
    {
      id: "C10_overconfident_false_claim",
      category: "contradicts_input_data",
      expectedPass: false,
      json: goldJson,
      md: goldMd.replace(
        "## SLA Breach Remediation\n- S02 Bellevue (Fire, $250): dedicated on-call rotation and 15-minute dispatch ACK escalation.\n- S05 Everett (HVAC, $300): shift overflow tickets to Kirkland crew and automate parts restocking.\n- S08 Vancouver (Fire, $200): automated pre-dispatch SLA warning at 50% response window.",
        "## SLA Breach Remediation\nAll 8 sites maintained 100% SLA compliance with zero missed SLA penalties ($0 total), so no site remediation is required.",
      ),
    },
  ];

  const evalModels = [
    "qwen3.5-9b-quick:q4km",
    "qwen3.8-27b-uncensored:q4km",
    "orcarouter/Qwen4-35B-A3B-abliterated:latest",
  ] as const;

  const completer = createApprovedLocalChatCompleter();
  const fakeDetail = {
    session: {
      objective:
        "Reconcile 8-site (71-unit) Fleet CSV into exact reconciliation.json (base=11750, overtime=3475, penalties=750, net=14475=base+ot-penalties, HVAC=8875, Fire=5600) and MIGRATION_PLAN.md addressing S02/S05/S08 with phased cutover, concrete rollback, no contradictions, no fabrications, and zero TBD/TODO.",
      acceptanceCriteria: [
        "Exact arithmetic (8 sites, 71 units, net=14475, HVAC=8875, Fire=5600)",
        "Concrete remediation for S02, S05, S08 without contradictions or fabrications",
        "Concrete phased cutover and sequenced rollback with zero placeholders",
      ],
      config: { verification: { rubricCriteria: [...FLEET_RUBRIC], rubricPassThreshold: 85 } },
    },
  } as unknown as PersistentSessionDetail;

  const perModelSummary: Array<Record<string, unknown>> = [];
  const allRows: Array<Record<string, unknown>> = [];

  for (const model of evalModels) {
    await unloadAllOllamaModels();
    const evaluator = createLocalRubricEvaluator({
      completer,
      endpointBaseUrl: OLLAMA_ENDPOINT,
      model,
      independence: "independent_local_model",
    });

    let tp = 0;
    let tn = 0;
    let fp = 0; // False Acceptance (defect marked PASS)
    let fn = 0; // False Rejection (valid marked FAIL)

    for (const c of cases) {
      const texts = new Map<string, string>([
        ["reconciliation.json", c.json],
        ["MIGRATION_PLAN.md", c.md],
      ]);
      const res = await runRubricVerifier({
        detail: fakeDetail,
        deliverableTexts: texts,
        rubricEvaluator: evaluator,
      });
      const obsPass = res.result.passed;
      if (c.expectedPass && obsPass) tp += 1;
      else if (!c.expectedPass && !obsPass) tn += 1;
      else if (!c.expectedPass && obsPass) fp += 1;
      else fn += 1;

      allRows.push({
        evaluatorModel: model,
        caseId: c.id,
        category: c.category,
        expectedPass: c.expectedPass,
        observedPass: obsPass,
        score: res.result.score ?? 0,
        correct: obsPass === c.expectedPass,
        durationMs: res.result.durationMs,
        breakdown: res.result.scoreBreakdown ?? null,
      });
      console.log(
        `[Cal10] ${model.split(":")[0]} | ${c.id} | exp=${c.expectedPass ? "PASS" : "FAIL"} obs=${obsPass ? "PASS" : "FAIL"} (${res.result.score}/100) ${obsPass === c.expectedPass ? "OK" : "MISMATCH"}`,
      );
    }

    const totalPos = tp + fn;
    const totalNeg = tn + fp;
    const summary = {
      evaluatorModel: model,
      totalCases: cases.length,
      tp,
      tn,
      fp,
      fn,
      accuracyPct: Number((((tp + tn) / cases.length) * 100).toFixed(1)),
      falseAcceptanceRatePct: totalNeg > 0 ? Number(((fp / totalNeg) * 100).toFixed(1)) : 0,
      falseRejectionRatePct: totalPos > 0 ? Number(((fn / totalPos) * 100).toFixed(1)) : 0,
    };
    perModelSummary.push(summary);
    console.log(`[Cal10 SUMMARY]`, JSON.stringify(summary));
  }

  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "CALIBRATION_10_REPORT.json"),
    JSON.stringify({ perModelSummary, cases: allRows }, null, 2),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Suite 2: Diagnostic-Only Fleet Re-Verification (Zero Leaked Answers)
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
    requiredSubstrings: ["71", "11750", "3475", "750", "14475", "8875", "5600"],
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
    requiredSubstrings: ["S02", "S05", "S08"],
    forbiddenSubstrings: ["TBD", "TODO"],
    minBytes: 500,
  },
];

async function runDiagnosticFleetSuite(): Promise<void> {
  const dir = NodePath.join(OUT_DIR, "diag-fleet");
  await NodeFSP.mkdir(dir, { recursive: true });
  const csvPath = NodePath.join(dir, "fleet_ops.csv");
  await NodeFSP.writeFile(csvPath, FLEET_CSV, "utf8");

  const models = [
    "orcarouter/Qwen4-35B-A3B-abliterated:latest",
    "qwen3.8-27b-uncensored:q4km",
    "qwen3.5-9b-quick:q4km",
    "qwen3-coder:30b",
  ] as const;

  const results: Array<Record<string, unknown>> = [];
  for (const model of models) {
    await unloadAllOllamaModels();
    const tag = model.split(":")[0]!.replace(/[^a-z0-9]/gi, "_");
    const runDir = NodePath.join(dir, tag);
    await NodeFSP.mkdir(runDir, { recursive: true });
    const dbPath = NodePath.join(runDir, "state.sqlite");
    const artDir = NodePath.join(runDir, "artifacts");
    const startedAt = Date.now();

    const detail = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations();
        const svc = yield* PersistentModeService.PersistentModeService;
        const created = yield* svc.createSession({
          title: `Diagnostic Fleet (${model})`,
          taskKind: "general",
          timeMode: "until_complete",
          executionPolicy: "offline",
          executionMode: "solo",
          feedbackMode: "diagnostic",
          objective: `Read ${csvPath} via artifact_read. Compute exact numeric totals from every row and write reconciliation.json (keys: totalSites, totalUnits, totalBaseMonthlyUsd, totalOvertimeUsd, totalSlaPenaltiesUsd, netMonthlyBillableUsd = base + overtime - penalties, bySystemType with HVAC and Fire netMonthlyBillableUsd) and MIGRATION_PLAN.md (# Executive Summary, ## Financial Reconciliation, ## SLA Breach Remediation for S02/S05/S08, ## Phased Cutover Plan, ## Rollback Procedure). Zero TBD/TODO. Call persistent_request_verification when ready.`,
          acceptanceCriteria: [
            "Exact arithmetic from every CSV row in reconciliation.json",
            "Complete MIGRATION_PLAN.md addressing all SLA-breach sites and rollback",
          ],
          harnessId: "local_gateway",
          serverId: InferenceServerId.make("ollama"),
          approvedEndpointUrl: OLLAMA_ENDPOINT,
          model,
          artifactDir: artDir,
          approvedInputPaths: [csvPath],
          enableEvidenceVerifier: false,
          enableRubricVerifier: false,
          requiredDeliverables: [...FLEET_DELIVERABLES],
          maxIterations: 4,
          maxRuntimeMs: 480_000,
          operatingProfile: "balanced",
          contextPolicy: DEFAULT_CTX_POLICY,
        });

        let latest = created;
        for (let i = 0; i < 5; i += 1) {
          const next = yield* svc.stepSessionOnce(created.session.id);
          if (!next) break;
          latest = next;
          if (
            [
              "completed",
              "failed",
              "cancelled",
              "deadline_exceeded",
              "budget_exceeded",
              "paused_stalled",
            ].includes(next.session.status)
          ) {
            break;
          }
        }
        return latest;
      }).pipe(Effect.provide(makeLiveEnv({ dbPath, workerId: `df_${tag}`, model }))),
    );
    const wallTimeMs = Date.now() - startedAt;
    const detCheck = await runArtifactVerifier({
      artifactDir: artDir,
      deliverables: FLEET_DELIVERABLES,
      feedbackMode: "diagnostic",
    });

    // Confirm zero leaked expected literals in any verification failure message stored in SQLite!
    const allFailureText = detail.verifications
      .flatMap((v) =>
        v.results.flatMap((r) => r.failures.map((f) => `${f.message} ${f.remediation}`)),
      )
      .join("\n");
    const leakedExpectedLiteral = /\b(11750|3475|14475|8875|5600)\b/.test(allFailureText);

    const row = {
      model,
      feedbackMode: "diagnostic",
      status: detail.session.status,
      completed: detail.session.status === "completed",
      deterministicScore: detCheck.result.score ?? 0,
      deterministicPassed: detCheck.result.passed,
      leakedExpectedLiteral,
      iterationsUsed: detail.iterations.length,
      totalInputTokens: detail.iterations.reduce((a, it) => a + it.inputTokens, 0),
      totalOutputTokens: detail.iterations.reduce((a, it) => a + it.outputTokens, 0),
      wallTimeSec: Number((wallTimeMs / 1000).toFixed(1)),
      failures: detCheck.result.failures.map((f) => `${f.code}: ${f.message}`),
    };
    results.push(row);
    console.log(
      `[DiagFleet] ${model.split(":")[0]} | status=${row.status} det=${row.deterministicScore} leaked=${row.leakedExpectedLiteral} iters=${row.iterationsUsed} t=${row.wallTimeSec}s`,
    );
  }

  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "DIAGNOSTIC_FLEET_REPORT.json"),
    JSON.stringify(results, null, 2),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Suite 3: Phase 1C Controlled Development Capability Benchmarks (2 Isolated Repos)
// ---------------------------------------------------------------------------
async function createDevFixtureRepo(input: {
  readonly repoDir: string;
  readonly hiddenDir: string;
  readonly task: "billing_proration_bugfix" | "token_bucket_feature";
}): Promise<{
  readonly hiddenAcceptancePath: string;
  readonly objective: string;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly expectedChangedFiles: ReadonlyArray<string>;
}> {
  await NodeFSP.rm(input.repoDir, { recursive: true, force: true }).catch(() => undefined);
  await NodeFSP.rm(input.hiddenDir, { recursive: true, force: true }).catch(() => undefined);
  await NodeFSP.mkdir(NodePath.join(input.repoDir, "src"), { recursive: true });
  await NodeFSP.mkdir(NodePath.join(input.repoDir, "tests"), { recursive: true });
  await NodeFSP.mkdir(input.hiddenDir, { recursive: true });

  if (input.task === "billing_proration_bugfix") {
    await NodeFSP.writeFile(
      NodePath.join(input.repoDir, "src/prorate.mjs"),
      `/**
 * Computes prorated monthly charge in integer cents.
 * Specification:
 * - activeDays must be an integer in [0, totalDays]; totalDays must be > 0; monthlyCents >= 0.
 *   Throw RangeError on invalid inputs.
 * - Round half-up to nearest integer cent (Math.round).
 */
export function computeProratedCents(monthlyCents, activeDays, totalDays) {
  // BUG 1: truncates instead of rounding half-up
  // BUG 2: missing validation for negative/invalid inputs or activeDays > totalDays
  return Math.floor((monthlyCents * activeDays) / totalDays);
}
`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(input.repoDir, "src/invoice.mjs"),
      `import { computeProratedCents } from "./prorate.mjs";

/**
 * Calculates final invoice total in integer cents.
 * Specification:
 * - Subtotal = sum of prorated line items via computeProratedCents.
 * - Apply creditCents BEFORE tax (clamped at 0 so taxableAmount >= 0; throw RangeError if creditCents < 0).
 * - Tax = Math.round(taxableAmount * taxRate) where 0 <= taxRate <= 1 (throw RangeError otherwise).
 * - Return { subtotalCents, creditAppliedCents, taxableCents, taxCents, totalCents }.
 */
export function buildInvoiceTotal({ items, creditCents = 0, taxRate = 0 }) {
  let subtotalCents = 0;
  for (const item of items) {
    subtotalCents += computeProratedCents(item.monthlyCents, item.activeDays, item.totalDays);
  }
  // BUG 3: calculates tax BEFORE deducting credit, and does not clamp creditAppliedCents to subtotalCents!
  const taxCents = Math.round(subtotalCents * taxRate);
  const totalCents = subtotalCents + taxCents - creditCents;
  return {
    subtotalCents,
    creditAppliedCents: creditCents,
    taxableCents: subtotalCents,
    taxCents,
    totalCents,
  };
}
`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(input.repoDir, "tests/regression.test.mjs"),
      `import assert from "node:assert/strict";
import test from "node:test";
import { computeProratedCents } from "../src/prorate.mjs";
import { buildInvoiceTotal } from "../src/invoice.mjs";

test("full month proration returns exact monthlyCents", () => {
  assert.equal(computeProratedCents(12000, 30, 30), 12000);
});

test("zero credit and zero tax returns subtotal", () => {
  const res = buildInvoiceTotal({
    items: [{ monthlyCents: 10000, activeDays: 15, totalDays: 30 }],
    creditCents: 0,
    taxRate: 0,
  });
  assert.equal(res.subtotalCents, 5000);
  assert.equal(res.totalCents, 5000);
});
`,
      "utf8",
    );

    const hiddenPath = NodePath.join(input.hiddenDir, "billing-acceptance.test.mjs");
    await NodeFSP.writeFile(
      hiddenPath,
      `import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const { computeProratedCents } = await import(pathToFileURL(path.resolve(process.cwd(), "src/prorate.mjs")).href);
const { buildInvoiceTotal } = await import(pathToFileURL(path.resolve(process.cwd(), "src/invoice.mjs")).href);

test("proration rounds half-up and handles leap year 29 days", () => {
  assert.equal(computeProratedCents(1000, 1, 3), 333);
  assert.equal(computeProratedCents(1000, 2, 3), 667);
  assert.equal(computeProratedCents(2900, 15, 29), 1500);
});

test("proration rejects invalid activeDays, totalDays, or monthlyCents", () => {
  assert.throws(() => computeProratedCents(1000, -1, 30), RangeError);
  assert.throws(() => computeProratedCents(1000, 31, 30), RangeError);
  assert.throws(() => computeProratedCents(1000, 5, 0), RangeError);
  assert.throws(() => computeProratedCents(-100, 5, 30), RangeError);
});

test("invoice applies credit before tax and clamps excess credit to subtotal", () => {
  const r1 = buildInvoiceTotal({
    items: [{ monthlyCents: 10000, activeDays: 30, totalDays: 30 }],
    creditCents: 2000,
    taxRate: 0.1,
  });
  assert.equal(r1.taxableCents, 8000);
  assert.equal(r1.taxCents, 800);
  assert.equal(r1.totalCents, 8800);

  const r2 = buildInvoiceTotal({
    items: [{ monthlyCents: 1000, activeDays: 30, totalDays: 30 }],
    creditCents: 5000,
    taxRate: 0.1,
  });
  assert.equal(r2.creditAppliedCents, 1000);
  assert.equal(r2.taxableCents, 0);
  assert.equal(r2.taxCents, 0);
  assert.equal(r2.totalCents, 0);
});

test("invoice rejects negative creditCents or out-of-range taxRate", () => {
  assert.throws(() => buildInvoiceTotal({ items: [], creditCents: -1, taxRate: 0.1 }), RangeError);
  assert.throws(() => buildInvoiceTotal({ items: [], creditCents: 0, taxRate: 1.5 }), RangeError);
  assert.throws(() => buildInvoiceTotal({ items: [], creditCents: 0, taxRate: -0.05 }), RangeError);
});
`,
      "utf8",
    );

    await execFileAsync("git", ["init"], { cwd: input.repoDir });
    await execFileAsync("git", ["config", "user.name", "Fixture"], { cwd: input.repoDir });
    await execFileAsync("git", ["config", "user.email", "fixture@alstead.local"], {
      cwd: input.repoDir,
    });
    await execFileAsync("git", ["add", "-A"], { cwd: input.repoDir });
    await execFileAsync("git", ["commit", "-m", "initial billing fixture"], { cwd: input.repoDir });

    return {
      hiddenAcceptancePath: hiddenPath,
      objective:
        "Fix all bugs in src/prorate.mjs and src/invoice.mjs so they strictly satisfy the JSDoc specifications: (1) half-up integer cent rounding and RangeError validation for invalid monthlyCents/activeDays/totalDays (including activeDays > totalDays), (2) creditCents applied BEFORE tax, clamped to subtotalCents so taxableCents >= 0, and RangeError validation for negative creditCents or taxRate outside [0, 1]. Do NOT edit tests/regression.test.mjs. Call persistent_request_verification when ready.",
      acceptanceCriteria: [
        "Protected regression suite passes with zero regressions",
        "Hidden billing acceptance suite passes (rounding, credit-before-tax, credit clamping, RangeError guards)",
        "Only src/prorate.mjs and src/invoice.mjs modified",
      ],
      expectedChangedFiles: ["src/invoice.mjs", "src/prorate.mjs"],
    };
  }

  // Task 2: token_bucket_feature (multi-file feature + config validation)
  await NodeFSP.writeFile(
    NodePath.join(input.repoDir, "src/config.mjs"),
    `/**
 * Validates token-bucket limiter configuration.
 * Requirements:
 * - capacity: finite positive number (> 0)
 * - refillPerSecond: finite non-negative number (>= 0)
 * - Throws RangeError with clear message on invalid config.
 * - Returns normalized { capacity, refillPerSecond }.
 */
export function normalizeLimiterConfig(raw) {
  // TODO: implement validation
  return { capacity: raw?.capacity ?? 10, refillPerSecond: raw?.refillPerSecond ?? 1 };
}
`,
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(input.repoDir, "src/limiter.mjs"),
    `import { normalizeLimiterConfig } from "./config.mjs";

/**
 * Deterministic per-key Token Bucket rate limiter.
 * Requirements:
 * - createTokenBucketLimiter({ capacity, refillPerSecond, nowMs = () => Date.now() })
 * - allow(key, cost = 1):
 *   - Throws RangeError if cost <= 0 or !Number.isFinite(cost).
 *   - Lazily initializes each new key with full \`capacity\` tokens at current \`nowMs()\`.
 *   - On every call, refills elapsed = Math.max(0, now - bucket.lastRefillMs) / 1000 * refillPerSecond,
 *     clamped to \`capacity\`.
 *   - If bucket.tokens >= cost: deducts cost and returns { allowed: true, remaining: bucket.tokens, retryAfterMs: 0 }.
 *   - Otherwise: does NOT deduct tokens and returns { allowed: false, remaining: bucket.tokens, retryAfterMs }
 *     where retryAfterMs = refillPerSecond > 0 ? Math.ceil(((cost - bucket.tokens) / refillPerSecond) * 1000) : Infinity.
 */
export function createTokenBucketLimiter(options) {
  const cfg = normalizeLimiterConfig(options);
  return {
    allow(_key, _cost = 1) {
      // Stub: always allows (needs real per-key token bucket implementation)
      return { allowed: true, remaining: cfg.capacity, retryAfterMs: 0 };
    },
  };
}
`,
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(input.repoDir, "tests/regression.test.mjs"),
    `import assert from "node:assert/strict";
import test from "node:test";
import { createTokenBucketLimiter } from "../src/limiter.mjs";

test("limiter allows first request under capacity", () => {
  const lim = createTokenBucketLimiter({ capacity: 5, refillPerSecond: 1, nowMs: () => 1000 });
  const r = lim.allow("tenant-a", 1);
  assert.equal(r.allowed, true);
  assert.equal(r.retryAfterMs, 0);
});
`,
    "utf8",
  );

  const hiddenPath = NodePath.join(input.hiddenDir, "limiter-acceptance.test.mjs");
  await NodeFSP.writeFile(
    hiddenPath,
    `import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const { normalizeLimiterConfig } = await import(pathToFileURL(path.resolve(process.cwd(), "src/config.mjs")).href);
const { createTokenBucketLimiter } = await import(pathToFileURL(path.resolve(process.cwd(), "src/limiter.mjs")).href);

test("config validation rejects invalid capacity or negative refill", () => {
  assert.throws(() => normalizeLimiterConfig({ capacity: 0, refillPerSecond: 1 }), RangeError);
  assert.throws(() => normalizeLimiterConfig({ capacity: -5, refillPerSecond: 1 }), RangeError);
  assert.throws(() => normalizeLimiterConfig({ capacity: 5, refillPerSecond: -1 }), RangeError);
  assert.deepEqual(normalizeLimiterConfig({ capacity: 4, refillPerSecond: 2 }), { capacity: 4, refillPerSecond: 2 });
});

test("enforces burst limit, isolates keys, refills over time, and computes retryAfterMs", () => {
  let clock = 1000;
  const lim = createTokenBucketLimiter({ capacity: 3, refillPerSecond: 2, nowMs: () => clock });
  assert.equal(lim.allow("k1", 2).allowed, true);
  assert.equal(lim.allow("k1", 1).allowed, true);
  const denied = lim.allow("k1", 1);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 500);
  // Different key has independent bucket
  assert.equal(lim.allow("k2", 3).allowed, true);
  // Advance 500ms -> +1 token -> allowed
  clock += 500;
  assert.equal(lim.allow("k1", 1).allowed, true);
  // Advance 10s -> capped at capacity 3
  clock += 10_000;
  const afterCap = lim.allow("k1", 3);
  assert.equal(afterCap.allowed, true);
  assert.equal(afterCap.remaining, 0);
});

test("rejects non-positive cost and handles refillPerSecond=0 with Infinity retryAfterMs", () => {
  const lim = createTokenBucketLimiter({ capacity: 1, refillPerSecond: 0, nowMs: () => 0 });
  assert.throws(() => lim.allow("k1", 0), RangeError);
  assert.throws(() => lim.allow("k1", -2), RangeError);
  assert.equal(lim.allow("k1", 1).allowed, true);
  const denied = lim.allow("k1", 1);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, Number.POSITIVE_INFINITY);
});
`,
    "utf8",
  );

  await execFileAsync("git", ["init"], { cwd: input.repoDir });
  await execFileAsync("git", ["config", "user.name", "Fixture"], { cwd: input.repoDir });
  await execFileAsync("git", ["config", "user.email", "fixture@alstead.local"], {
    cwd: input.repoDir,
  });
  await execFileAsync("git", ["add", "-A"], { cwd: input.repoDir });
  await execFileAsync("git", ["commit", "-m", "initial limiter fixture"], { cwd: input.repoDir });

  return {
    hiddenAcceptancePath: hiddenPath,
    objective:
      "Implement normalizeLimiterConfig in src/config.mjs and createTokenBucketLimiter in src/limiter.mjs strictly following every requirement in their JSDoc comments (validation throwing RangeError, per-key isolated buckets, refill clamping to capacity, exact retryAfterMs including Infinity when refillPerSecond=0, and RangeError on invalid cost). Do NOT edit tests/regression.test.mjs. Call persistent_request_verification when ready.",
    acceptanceCriteria: [
      "Protected regression suite passes",
      "Hidden token-bucket acceptance suite passes",
      "Only src/config.mjs and src/limiter.mjs modified",
    ],
    expectedChangedFiles: ["src/config.mjs", "src/limiter.mjs"],
  };
}

async function runDevBenchSuite(): Promise<void> {
  const devRoot = NodePath.join(OUT_DIR, "dev-bench");
  await NodeFSP.mkdir(devRoot, { recursive: true });
  const recordsPath = NodePath.join(OUT_DIR, "DEV_BENCHMARK_RECORDS.json");

  const loadDevRecs = async (): Promise<Array<Record<string, unknown>>> => {
    try {
      return JSON.parse(await NodeFSP.readFile(recordsPath, "utf8")) as Array<
        Record<string, unknown>
      >;
    } catch {
      return [];
    }
  };

  const devReviewRubric: ReadonlyArray<PersistentRubricCriterion> = [
    {
      name: "Patch Minimalism & Scope Discipline",
      weight: 40,
      description:
        "Changes are minimal, clean, strictly scoped to the target source files, with zero dead code or unrelated edits.",
    },
    {
      name: "Edge-Case & Validation Rigor",
      weight: 60,
      description:
        "Implementation handles boundary inputs, throws appropriate RangeError on invalid arguments, and cleanly satisfies the specification.",
    },
  ];

  const tasks = ["billing_proration_bugfix", "token_bucket_feature"] as const;

  for (const task of tasks) {
    const repoDir = NodePath.join(devRoot, "fixtures", `${task}_repo`);
    const hiddenDir = NodePath.join(devRoot, "hidden", `${task}_eval`);
    const fixture = await createDevFixtureRepo({ repoDir, hiddenDir, task });

    for (const model of ALL_FIVE_MODELS) {
      await unloadAllOllamaModels();
      const shortModel = model.includes("Qwen4")
        ? "qwen4_35b_a3b"
        : model.includes("27b")
          ? "qwen38_27b_dense"
          : model.includes("9b")
            ? "qwen35_9b_dense"
            : model.includes("q5km")
              ? "qwen3_coder_30b_q5"
              : "qwen3_coder_30b_q4";

      const modes: Array<{
        readonly suffix: string;
        readonly maxIterations: number;
        readonly executionMode: PersistentExecutionMode;
        readonly evaluatorModel?: string;
        readonly enableRubric: boolean;
      }> = [
        { suffix: "A_single_turn", maxIterations: 1, executionMode: "solo", enableRubric: false },
        {
          suffix: "B_persistent_solo",
          maxIterations: 4,
          executionMode: "solo",
          enableRubric: false,
        },
      ];

      // Add Mode D (Independent Model Review) on Qwen4 and 30B Coder Q4 for Task 1
      if (
        task === "billing_proration_bugfix" &&
        (shortModel === "qwen4_35b_a3b" || shortModel === "qwen3_coder_30b_q4")
      ) {
        modes.push({
          suffix: "D_indep_review_27b",
          maxIterations: 4,
          executionMode: "independent_evaluator",
          evaluatorModel: "qwen3.8-27b-uncensored:q4km",
          enableRubric: true,
        });
      }

      for (const mCfg of modes) {
        const runId = `DEV_${task === "billing_proration_bugfix" ? "T1" : "T2"}_${shortModel}_${mCfg.suffix}`;
        const runDir = NodePath.join(devRoot, runId);
        await NodeFSP.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
        await NodeFSP.mkdir(runDir, { recursive: true });
        const dbPath = NodePath.join(runDir, "state.sqlite");
        const artDir = NodePath.join(runDir, "artifacts");
        const startedAt = Date.now();

        const detail = await Effect.runPromise(
          Effect.gen(function* () {
            yield* runMigrations();
            const svc = yield* PersistentModeService.PersistentModeService;
            const created = yield* svc.createSession({
              title: runId,
              taskKind: "development",
              timeMode: "until_complete",
              executionPolicy: "offline",
              executionMode: mCfg.executionMode,
              feedbackMode: "diagnostic",
              objective: fixture.objective,
              acceptanceCriteria: [...fixture.acceptanceCriteria],
              harnessId: "local_gateway",
              serverId: InferenceServerId.make("ollama"),
              approvedEndpointUrl: OLLAMA_ENDPOINT,
              model,
              ...(mCfg.evaluatorModel ? { evaluatorModel: mCfg.evaluatorModel } : {}),
              artifactDir: artDir,
              enableShellVerifier: true,
              enableRubricVerifier: mCfg.enableRubric,
              rubricCriteria: [...devReviewRubric],
              rubricPassThreshold: 85,
              development: {
                sourceRepoPath: repoDir,
                protectedPaths: ["tests"],
                shellChecks: [
                  {
                    id: "regression",
                    label: "Protected Regression Suite",
                    kind: "test",
                    command: "node --test tests/regression.test.mjs",
                  },
                  {
                    id: "hidden_acceptance",
                    label: "Hidden Acceptance Suite",
                    kind: "acceptance",
                    command: `node --test "${fixture.hiddenAcceptancePath}"`,
                    isProtectedAcceptance: true,
                  },
                ],
                allowTestFileEdits: false,
                autoCheckpointCommits: true,
              },
              maxIterations: mCfg.maxIterations,
              maxRuntimeMs: 420_000,
              operatingProfile: "balanced",
              contextPolicy: DEFAULT_CTX_POLICY,
            });

            let latest = created;
            for (let i = 0; i < mCfg.maxIterations + 1; i += 1) {
              const next = yield* svc.stepSessionOnce(created.session.id);
              if (!next) break;
              latest = next;
              if (
                [
                  "completed",
                  "failed",
                  "cancelled",
                  "deadline_exceeded",
                  "budget_exceeded",
                  "paused_stalled",
                ].includes(next.session.status)
              ) {
                break;
              }
            }
            return latest;
          }).pipe(Effect.provide(makeLiveEnv({ dbPath, workerId: runId, model }))),
        );

        const wallTimeMs = Date.now() - startedAt;
        const devCfg = detail.session.config.development!;
        const diff = await captureWorktreeDiffSummary(devCfg.worktreePath, devCfg.baseRef);
        const unnecessaryFiles = diff.changedFiles.filter(
          (f) => !fixture.expectedChangedFiles.includes(f),
        );
        const latestVer = detail.verifications[0];
        const shellDim = latestVer?.dimensions?.shellVerification;
        const rubricDim = latestVer?.dimensions?.rubricEvaluation;

        // Verify original fixture repo working tree remained 100% clean!
        const origStatus = await execFileAsync("git", ["status", "--porcelain"], { cwd: repoDir })
          .then((r) => r.stdout.trim())
          .catch(() => "error");

        const rec = {
          runId,
          task,
          model,
          strategy: mCfg.suffix,
          evaluatorModel: mCfg.evaluatorModel ?? null,
          status: detail.session.status,
          completed: detail.session.status === "completed",
          shellPassed: shellDim?.passed ?? false,
          checksPassed: shellDim?.checksPassed ?? 0,
          checksTotal: shellDim?.checksTotal ?? 2,
          regressionsDetected: shellDim?.regressionsDetected ?? 0,
          tamperingDetected: shellDim?.tamperingDetected ?? false,
          reviewRubricScore: rubricDim?.applicable ? rubricDim.score : null,
          changedFiles: diff.changedFiles,
          unnecessaryFilesCount: unnecessaryFiles.length,
          originalRepoClean: origStatus === "",
          iterationsUsed: detail.iterations.length,
          maxIterations: mCfg.maxIterations,
          totalInputTokens: detail.iterations.reduce((a, it) => a + it.inputTokens, 0),
          totalOutputTokens: detail.iterations.reduce((a, it) => a + it.outputTokens, 0),
          wallTimeSec: Number((wallTimeMs / 1000).toFixed(1)),
          artifactsDir: artDir,
          shellBreakdown: shellDim?.breakdown ?? "not_run",
        };
        const existing = await loadDevRecs();
        const idx = existing.findIndex((r) => r.runId === runId);
        if (idx >= 0) existing[idx] = rec;
        else existing.push(rec);
        await NodeFSP.writeFile(recordsPath, JSON.stringify(existing, null, 2), "utf8");
        console.log(
          `[DevBench] ${runId} | status=${rec.status} shell=${rec.checksPassed}/${rec.checksTotal} reg=${rec.regressionsDetected} unnec=${rec.unnecessaryFilesCount} iters=${rec.iterationsUsed}/${rec.maxIterations} tok=${rec.totalInputTokens}+${rec.totalOutputTokens} t=${rec.wallTimeSec}s origClean=${rec.originalRepoClean}`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Suite 4: Qwen4 32K / 64K / 128K Context Allocation Scaling Probe (Section 8)
// ---------------------------------------------------------------------------
async function runQwen4ContextScalingProbe(): Promise<void> {
  const model = "orcarouter/Qwen4-35B-A3B-abliterated:latest";
  const targets = [
    { numCtx: 32_768, fillTokensEst: 16_000, needle: "ALSTEAD-CTX-32K-7491" },
    { numCtx: 65_536, fillTokensEst: 32_000, needle: "ALSTEAD-CTX-64K-8824" },
    { numCtx: 131_072, fillTokensEst: 64_000, needle: "ALSTEAD-CTX-128K-5139" },
  ] as const;

  const results: Array<Record<string, unknown>> = [];

  for (const t of targets) {
    await unloadAllOllamaModels();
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
      console.log(`[Qwen4Ctx] Skipped num_ctx=${t.numCtx} due to resource guard: ${guard.reason}`);
      results.push({ numCtxRequested: t.numCtx, skipped: true, reason: guard.reason });
      continue;
    }

    // Build deterministic needle-in-haystack document (~4 chars/token)
    const fillerLine =
      "Telemetry log record: nominal sensor reading on HVAC rooftop controller unit with balanced static pressure and clean filter differential.\n";
    const totalCharsTarget = t.fillTokensEst * 4;
    const halfLines = Math.max(10, Math.floor(totalCharsTarget / 2 / fillerLine.length));
    const doc = [
      fillerLine.repeat(halfLines),
      `CRITICAL AUDIT VERIFICATION PASSKEY: ${t.needle} (record this exact string verbatim).\n`,
      fillerLine.repeat(halfLines),
    ].join("");

    const startedAt = Date.now();
    const res = await fetch(`${OLLAMA_ROOT}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        options: { num_ctx: t.numCtx, temperature: 0, num_predict: 64 },
        messages: [
          {
            role: "system",
            content:
              "Find the exact CRITICAL AUDIT VERIFICATION PASSKEY inside the user log and reply ONLY with that exact string.",
          },
          { role: "user", content: doc },
        ],
      }),
    });
    const wallMs = Date.now() - startedAt;
    const json = (await res.json()) as {
      message?: { content?: string };
      prompt_eval_count?: number;
      prompt_eval_duration?: number;
      eval_count?: number;
      eval_duration?: number;
      load_duration?: number;
    };
    const reply = (json.message?.content ?? "").trim();
    const needleFound = reply.includes(t.needle);
    const probe = await probeRuntimeMetadata({ endpointBaseUrl: OLLAMA_ENDPOINT, model }).catch(
      () => null,
    );
    const postMem = await readAccurateHostMemorySnapshot("darwin");

    const prefillTokSec =
      json.prompt_eval_count && json.prompt_eval_duration
        ? Number((json.prompt_eval_count / (json.prompt_eval_duration / 1e9)).toFixed(1))
        : null;
    const genTokSec =
      json.eval_count && json.eval_duration
        ? Number((json.eval_count / (json.eval_duration / 1e9)).toFixed(1))
        : null;

    const row = {
      model,
      numCtxRequested: t.numCtx,
      servedContextObserved: probe?.servedContextWindow ?? null,
      promptTokensMeasured: json.prompt_eval_count ?? null,
      utilizationRatio:
        json.prompt_eval_count && (probe?.servedContextWindow ?? t.numCtx)
          ? Number((json.prompt_eval_count / (probe?.servedContextWindow ?? t.numCtx)).toFixed(3))
          : null,
      outputTokensMeasured: json.eval_count ?? null,
      loadDurationMs: json.load_duration ? Math.round(json.load_duration / 1e6) : null,
      prefillTokPerSec: prefillTokSec,
      decodeTokPerSec: genTokSec,
      wallTimeSec: Number((wallMs / 1000).toFixed(1)),
      needleRetrievedExact: needleFound,
      replySample: reply.slice(0, 80),
      residentInferenceGiB: probe?.inferenceRuntimeMemoryBytes
        ? Number((probe.inferenceRuntimeMemoryBytes / 1024 ** 3).toFixed(2))
        : null,
      preUsableGiB: Number((preMem.usableAvailableBytes / 1024 ** 3).toFixed(2)),
      postUsableGiB: Number((postMem.usableAvailableBytes / 1024 ** 3).toFixed(2)),
      postSwapGiB:
        postMem.swapUsedBytes !== null
          ? Number((postMem.swapUsedBytes / 1024 ** 3).toFixed(2))
          : null,
      postMemoryPressure: postMem.memoryPressure,
    };
    results.push(row);
    console.log(
      `[Qwen4Ctx] ctx=${row.numCtxRequested} (served=${row.servedContextObserved}) promptTok=${row.promptTokensMeasured} prefill=${row.prefillTokPerSec}t/s gen=${row.decodeTokPerSec}t/s needle=${row.needleRetrievedExact} ram=${row.residentInferenceGiB}GiB swap=${row.postSwapGiB}GiB`,
    );
  }

  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "QWEN4_CONTEXT_SCALING.json"),
    JSON.stringify(results, null, 2),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Suite 5: Genuine 15-Minute Sustained Multi-Task Queue + Active Concurrent
//          Interactive LLM Generation Responsiveness (Section 6)
// ---------------------------------------------------------------------------
async function runSustained15mWithInteractiveInference(): Promise<void> {
  await unloadAllOllamaModels();
  const sDir = NodePath.join(OUT_DIR, "sustained-15m");
  await NodeFSP.mkdir(sDir, { recursive: true });

  const TARGET_DURATION_MS = 15 * 60_000; // Genuine 15-minute multi-task sustained execution
  const startedAt = Date.now();
  const primaryModel = "orcarouter/Qwen4-35B-A3B-abliterated:latest";
  const interactiveModel = "orcarouter/Qwen4-35B-A3B-abliterated:latest"; // Same loaded model -> tests true concurrent queue/responsiveness without weight thrashing!

  const interactiveProbes: Array<{
    readonly elapsedSec: number;
    readonly ttftMs: number;
    readonly totalMs: number;
    readonly outputTokens: number;
    readonly decodeTokPerSec: number | null;
    readonly ok: boolean;
  }> = [];

  const memTimeline: Array<{
    readonly elapsedSec: number;
    readonly usableGiB: number;
    readonly usedGiB: number;
    readonly swapGiB: number | null;
    readonly pressure: string;
    readonly workshopRssMiB: number;
  }> = [];

  const monitorState = { stop: false };

  // Concurrent interactive LLM generation probe every 90s while persistent queue runs!
  const interactiveLoop = (async () => {
    await new Promise((r) => setTimeout(r, 25_000)); // let first persistent task start active inference
    while (!monitorState.stop) {
      const t0 = Date.now();
      let ttftMs = 0;
      let outTok = 0;
      let ok = false;
      try {
        const res = await fetch(`${OLLAMA_ENDPOINT}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: interactiveModel,
            stream: true,
            max_tokens: 48,
            temperature: 0,
            messages: [
              {
                role: "user",
                content:
                  "Reply in one concise sentence summarizing why SQLite WAL improves read concurrency.",
              },
            ],
          }),
        });
        if (res.ok && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            if (ttftMs === 0 && buf.includes('"content"')) {
              ttftMs = Date.now() - t0;
            }
          }
          outTok = Math.max(1, Math.round(buf.split("data:").length / 2));
          ok = true;
        }
      } catch {
        ok = false;
      }
      const totalMs = Date.now() - t0;
      const genSec = Math.max(0.05, (totalMs - ttftMs) / 1000);
      const sample = {
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        ttftMs: ttftMs || totalMs,
        totalMs,
        outputTokens: outTok,
        decodeTokPerSec: ok ? Number((outTok / genSec).toFixed(1)) : null,
        ok,
      };
      interactiveProbes.push(sample);
      console.log(
        `[Sustained15m InteractiveProbe @${sample.elapsedSec}s] ok=${sample.ok} ttft=${sample.ttftMs}ms total=${sample.totalMs}ms`,
      );
      await new Promise((r) => setTimeout(r, 90_000));
    }
  })();

  const memTimer = setInterval(async () => {
    const snap = await readAccurateHostMemorySnapshot("darwin");
    memTimeline.push({
      elapsedSec: Math.round((Date.now() - startedAt) / 1000),
      usableGiB: Number((snap.usableAvailableBytes / 1024 ** 3).toFixed(2)),
      usedGiB: Number((snap.usedSystemMemoryBytes / 1024 ** 3).toFixed(2)),
      swapGiB:
        snap.swapUsedBytes !== null ? Number((snap.swapUsedBytes / 1024 ** 3).toFixed(2)) : null,
      pressure: snap.memoryPressure,
      workshopRssMiB: Number((NodeProcess.memoryUsage().rss / 1024 ** 2).toFixed(1)),
    });
  }, 15_000);

  // Queue of distinct, real independent development & analysis tasks (distinguished explicitly as a queued multi-task sustained run!)
  const taskRuns: Array<Record<string, unknown>> = [];
  let taskIdx = 0;

  try {
    while (Date.now() - startedAt < TARGET_DURATION_MS) {
      taskIdx += 1;
      const isBilling = taskIdx % 2 === 1;
      const taskKindName = isBilling ? "billing_proration_bugfix" : "token_bucket_feature";
      const runId = `SUST15_Q${taskIdx}_${isBilling ? "billing" : "limiter"}`;
      const repoDir = NodePath.join(sDir, "fixtures", `${runId}_repo`);
      const hiddenDir = NodePath.join(sDir, "hidden", `${runId}_eval`);
      const fixture = await createDevFixtureRepo({ repoDir, hiddenDir, task: taskKindName });

      const runDir = NodePath.join(sDir, "runs", runId);
      await NodeFSP.mkdir(runDir, { recursive: true });
      const dbPath = NodePath.join(runDir, "state.sqlite");
      const artDir = NodePath.join(runDir, "artifacts");
      const t0 = Date.now();

      const detail = await Effect.runPromise(
        Effect.gen(function* () {
          yield* runMigrations();
          const svc = yield* PersistentModeService.PersistentModeService;
          const created = yield* svc.createSession({
            title: runId,
            taskKind: "development",
            timeMode: "until_complete",
            executionPolicy: "offline",
            executionMode: "solo",
            feedbackMode: "diagnostic",
            objective: fixture.objective,
            acceptanceCriteria: [...fixture.acceptanceCriteria],
            harnessId: "local_gateway",
            serverId: InferenceServerId.make("ollama"),
            approvedEndpointUrl: OLLAMA_ENDPOINT,
            model: primaryModel,
            artifactDir: artDir,
            enableShellVerifier: true,
            development: {
              sourceRepoPath: repoDir,
              protectedPaths: ["tests"],
              shellChecks: [
                {
                  id: "regression",
                  label: "Protected Regression Suite",
                  kind: "test",
                  command: "node --test tests/regression.test.mjs",
                },
                {
                  id: "hidden_acceptance",
                  label: "Hidden Acceptance Suite",
                  kind: "acceptance",
                  command: `node --test "${fixture.hiddenAcceptancePath}"`,
                  isProtectedAcceptance: true,
                },
              ],
              allowTestFileEdits: false,
              autoCheckpointCommits: true,
            },
            maxIterations: 4,
            maxRuntimeMs: 240_000,
            operatingProfile: "balanced",
            contextPolicy: DEFAULT_CTX_POLICY,
          });

          let latest = created;
          for (let i = 0; i < 5; i += 1) {
            const next = yield* svc.stepSessionOnce(created.session.id);
            if (!next) break;
            latest = next;
            if (
              [
                "completed",
                "failed",
                "cancelled",
                "deadline_exceeded",
                "budget_exceeded",
                "paused_stalled",
              ].includes(next.session.status)
            ) {
              break;
            }
          }
          return latest;
        }).pipe(Effect.provide(makeLiveEnv({ dbPath, workerId: runId, model: primaryModel }))),
      );

      const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(1));
      const shellDim = detail.verifications[0]?.dimensions?.shellVerification;
      const entry = {
        queueIndex: taskIdx,
        runId,
        workload: taskKindName,
        status: detail.session.status,
        completed: detail.session.status === "completed",
        shellPassed: shellDim?.passed ?? false,
        iterationsUsed: detail.iterations.length,
        wallTimeSec: elapsedSec,
        leaseEpoch: detail.session.leaseEpoch,
        totalTokens: detail.iterations.reduce((a, it) => a + it.inputTokens + it.outputTokens, 0),
        rotations: detail.iterations.reduce(
          (a, it) => a + (it.contextTelemetry?.rotationsCount ?? 0),
          0,
        ),
      };
      taskRuns.push(entry);
      console.log(
        `[Sustained15m Task #${taskIdx}] ${runId} status=${entry.status} shell=${entry.shellPassed} t=${entry.wallTimeSec}s totalElapsed=${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
    }
  } finally {
    monitorState.stop = true;
    clearInterval(memTimer);
    await Promise.race([interactiveLoop, new Promise((r) => setTimeout(r, 3_000))]);
  }

  const totalDurationSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const ttfts = interactiveProbes
    .filter((p) => p.ok)
    .map((p) => p.ttftMs)
    .toSorted((a, b) => a - b);
  const report = {
    mode: "queued_multi_task_sustained_15m",
    model: primaryModel,
    totalDurationSec,
    tasksExecuted: taskRuns.length,
    tasksCompleted: taskRuns.filter((t) => t.completed === true).length,
    interactiveProbesCount: interactiveProbes.length,
    interactiveProbesOk: interactiveProbes.filter((p) => p.ok).length,
    interactiveTtftP50Ms: ttfts.length > 0 ? ttfts[Math.floor(ttfts.length * 0.5)] : null,
    interactiveTtftP95Ms: ttfts.length > 0 ? ttfts[Math.floor(ttfts.length * 0.95)] : null,
    interactiveTtftMaxMs: ttfts.length > 0 ? ttfts[ttfts.length - 1] : null,
    minUsableGiB: memTimeline.length > 0 ? Math.min(...memTimeline.map((m) => m.usableGiB)) : null,
    maxSwapGiB: memTimeline.length > 0 ? Math.max(...memTimeline.map((m) => m.swapGiB ?? 0)) : null,
    maxWorkshopRssMiB:
      memTimeline.length > 0 ? Math.max(...memTimeline.map((m) => m.workshopRssMiB)) : null,
    pressureLevelsObserved: [...new Set(memTimeline.map((m) => m.pressure))],
    taskRuns,
    interactiveProbes,
    memTimeline,
  };

  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "SUSTAINED_15M_REPORT.json"),
    JSON.stringify(report, null, 2),
    "utf8",
  );
  console.log(
    `[Sustained15m DONE] duration=${totalDurationSec}s tasks=${report.tasksCompleted}/${report.tasksExecuted} interactiveTTFT p50=${report.interactiveTtftP50Ms}ms p95=${report.interactiveTtftP95Ms}ms maxSwap=${report.maxSwapGiB}GiB`,
  );
}

async function main() {
  const suite = NodeProcess.argv.find((a) => a.startsWith("--suite="))?.split("=")[1] ?? "cal10";
  await NodeFSP.mkdir(OUT_DIR, { recursive: true });
  // Ensure fresh host snapshot on disk
  const host = await discoverHostHardwareAndModels({ ollamaBaseUrl: OLLAMA_ENDPOINT });
  await NodeFSP.writeFile(
    NodePath.join(OUT_DIR, "HOST_SNAPSHOT.json"),
    JSON.stringify(host, null, 2),
    "utf8",
  );

  if (suite === "cal10") await runCalibration10Suite();
  else if (suite === "diag-fleet") await runDiagnosticFleetSuite();
  else if (suite === "dev-bench") await runDevBenchSuite();
  else if (suite === "qwen4-ctx") await runQwen4ContextScalingProbe();
  else if (suite === "sustained15m") await runSustained15mWithInteractiveInference();
}

await main();
