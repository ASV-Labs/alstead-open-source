/**
 * Phase 1A Live Local-Model Demonstration & Benchmarks:
 *   1) Generic Offline Non-Research Workload (structured CSV -> JSON + Markdown with deterministic
 *      verification, zero research tools/artifacts, and restart recovery)
 *   2) Washington State Commercial HVAC-R & Fire/Life Safety Research Benchmark:
 *      - Single-Turn Baseline (1 iteration, same model & retrieval)
 *      - Persistent Mode (up to 6 iterations, finding lifecycle + verdict cache + restart recovery)
 *      - Direct Cache-Off vs Cache-On equivalence & latency proof on the final verified state
 *
 * Runs 100% through authorized local inference (`http://127.0.0.1:11434/v1`, $0.00 external AI spend).
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalFetch:off globalConsole:off globalConsoleInEffect:off preferSchemaOverJson:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import {
  InferenceServerId,
  type InferenceServerSnapshot,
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
  createApprovedLocalChatCompleter,
  createLocalClaimEvaluator,
} from "../src/persistent/LocalGatewayHarness.ts";
import * as PersistentModeService from "../src/persistent/PersistentModeService.ts";
import { runArtifactVerifier, runEvidenceVerifier } from "../src/persistent/VerificationEngine.ts";
import * as ServerSettingsService from "../src/serverSettings.ts";

const MODEL =
  NodeProcess.env.PERSISTENT_MODEL || NodeProcess.env.PERSISTENT_BENCH_MODEL || "qwen3-coder:30b";
const EVALUATOR_MODEL =
  NodeProcess.env.PERSISTENT_EVALUATOR_MODEL ||
  NodeProcess.env.PERSISTENT_BENCH_EVALUATOR_MODEL ||
  "qwen3.5-9b-quick:q4km";
const ENDPOINT =
  NodeProcess.env.PERSISTENT_ENDPOINT ||
  NodeProcess.env.PERSISTENT_BENCH_ENDPOINT ||
  "http://127.0.0.1:11434/v1";
const OUTPUT_ROOT =
  NodeProcess.env.PERSISTENT_OUT_DIR ||
  NodeProcess.env.PERSISTENT_BENCH_OUT ||
  NodePath.join(NodeOS.tmpdir(), `alstead-persistent-demo-${Date.now()}`);
const MAX_ITERS = Math.max(
  2,
  Number.parseInt(NodeProcess.env.PERSISTENT_MAX_ITERATIONS || "6", 10) || 6,
);
const SUITE = NodeProcess.env.BENCHMARK_SUITE || "all"; // "all" | "non_research" | "research"

const ASSIGNMENT_OBJECTIVE = [
  "Investigate commercial HVAC-R and Fire & Life Safety software opportunities in Washington State.",
  "Identify existing software providers, publicly available pricing, recurring customer complaints, operational workflow problems, competitive gaps, and potential opportunities for a solo software developer.",
  "Explicitly distinguish verified findings, inference, assumptions, disputed claims, and unavailable information.",
  "Include [S#] citations backed by linked passages for material conclusions, and actively investigate evidence that contradicts the proposed opportunities.",
  "Use stable canonical finding IDs (e.g. f1, f2) when revising findings and never invent version suffixes like f1_v2.",
  "If a source returns HTTP 403/restricted, pivot to public primary sources and disclose source coverage and limitations.",
  "Write the final structured report to REPORT.md with sections: Executive Summary, Findings, Contradictions, Opportunities, Limitations.",
].join(" ");

const ACCEPTANCE_CRITERIA = [
  "Identify existing commercial HVAC-R and Fire & Life Safety software providers with publicly available pricing or note where pricing is unavailable",
  "Document recurring customer complaints and operational workflow problems backed by fetched sources",
  "Investigate Washington State regulatory/AHJ inspection context (e.g., NFPA 25/72, local AHJ portals) or mark unavailable if not found",
  "Actively investigate counter-evidence and contradictions challenging solo-developer opportunities",
  "Produce REPORT.md citing registered [S#] sources, separating verified findings from assumptions/inferences/unavailable info, and documenting source limitations",
];

const INITIAL_QUESTIONS = [
  "Who are the primary commercial HVAC-R and Fire & Life Safety software providers and what is their publicly available pricing?",
  "What recurring customer complaints and operational workflow problems are reported for commercial HVAC-R and fire inspection software?",
  "What Washington State fire/life safety or HVAC compliance/inspection workflow requirements affect contractors?",
  "What counter-evidence or incumbent strengths argue against a solo software developer building a competing product in this market?",
];

interface OllamaModelMetadata {
  readonly model: string;
  readonly family: string | null;
  readonly parameterSize: string | null;
  readonly quantizationLevel: string | null;
  readonly contextLength: number | null;
  readonly modifiedAt: string | null;
  readonly versionTag: string;
}

async function inspectOllamaModel(model: string): Promise<OllamaModelMetadata> {
  const ollamaRoot = ENDPOINT.replace(/\/v1\/?$/, "");
  try {
    const res = await fetch(`${ollamaRoot}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: model }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as {
      details?: { family?: string; parameter_size?: string; quantization_level?: string };
      model_info?: Record<string, unknown>;
      modified_at?: string;
    };
    let contextLength: number | null = null;
    if (data.model_info) {
      for (const [k, v] of Object.entries(data.model_info)) {
        if (k.endsWith(".context_length") && typeof v === "number") {
          contextLength = v;
          break;
        }
      }
    }
    const modifiedAt = typeof data.modified_at === "string" ? data.modified_at : null;
    return {
      model,
      family: data.details?.family ?? null,
      parameterSize: data.details?.parameter_size ?? null,
      quantizationLevel: data.details?.quantization_level ?? null,
      contextLength,
      modifiedAt,
      versionTag: `${model}@${modifiedAt ?? "local"}`,
    };
  } catch {
    return {
      model,
      family: null,
      parameterSize: null,
      quantizationLevel: null,
      contextLength: null,
      modifiedAt: null,
      versionTag: `${model}@unavailable`,
    };
  }
}

function makeLiveLocalEnv(
  dbPath: string,
  workerId: string,
  options?: { readonly disableVerdictCache?: boolean; readonly evaluatorModelVersion?: string },
) {
  const serverId = InferenceServerId.make("ollama");
  const sqlLayer = NodeSqliteClient.layer({ filename: dbPath });
  const snapshot: InferenceServerSnapshot = {
    id: serverId,
    displayName: "Local Ollama",
    baseUrl: ENDPOINT,
    enabled: true,
    status: "ready",
    checkedAt: null,
    models: [{ id: MODEL, servedContextWindow: 65536 }],
    apiProtocols: ["chat-completions"],
    onThisComputer: true,
  };
  const registryLayer = Layer.succeed(InferenceServerRegistry.InferenceServerRegistry, {
    current: Effect.succeed([snapshot]),
    streamChanges: Stream.empty,
    refresh: () => Effect.succeed([snapshot]),
    servedContextWindow: () => Effect.succeed(65536),
    publishGatewayQueue: () => Effect.void,
    unloadModel: () =>
      Effect.succeed({ unloaded: true, serverId, modelId: MODEL, message: "Unloaded" }),
  });
  const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.succeed({
      inferenceServers: {
        [serverId]: { baseUrl: ENDPOINT, enabled: true, displayName: "Local Ollama" },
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
      workerId,
      maxToolStepsPerIteration: 8,
      disableSchedulerRegistration: true,
      ...(options?.disableVerdictCache !== undefined
        ? { disableVerdictCache: options.disableVerdictCache }
        : {}),
      ...(options?.evaluatorModelVersion !== undefined
        ? { evaluatorModelVersion: options.evaluatorModelVersion }
        : {}),
    }),
  ).pipe(Layer.provide(storeLayer), Layer.provide(registryLayer), Layer.provide(settingsLayer));

  return Layer.mergeAll(sqlLayer, storeLayer, serviceLayer, registryLayer, settingsLayer);
}

interface RunSummary {
  readonly label: string;
  readonly status: string;
  readonly elapsedSec: number;
  readonly iterations: number;
  readonly sourcesAvailable: number;
  readonly sourcesRestricted: number;
  readonly distinctDomains: number;
  readonly findingsCurrent: number;
  readonly findingsSuperseded: number;
  readonly findingsRetracted: number;
  readonly supportedOrCorroborated: number;
  readonly disputedOrInconclusive: number;
  readonly contradictionsRecorded: number;
  readonly verificationPassed: boolean;
  readonly verificationScore: number | null;
  readonly hardFailsCount: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly inferenceDurationMs: number;
  readonly retrievalDurationMs: number;
  readonly verificationDurationMs: number;
  readonly peakRssMiB: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reportBytes: number;
  readonly restartRecovered: boolean;
  readonly artifactDir: string;
}

async function summarize(
  label: string,
  detail: PersistentSessionDetail,
  elapsedMs: number,
  restartRecovered: boolean,
): Promise<RunSummary> {
  const availableSources = detail.sources.filter(
    (s) => s.availability === "available" && s.duplicateOfSourceKey === null,
  );
  const restrictedSources = detail.sources.filter(
    (s) => s.availability === "restricted" || s.availability === "paywalled",
  );
  const currentFindings = detail.findings.filter(
    (f) =>
      f.isCurrent !== false &&
      f.retired !== true &&
      f.lifecycleStatus !== "superseded" &&
      f.lifecycleStatus !== "retracted",
  );
  const domains = new Set(availableSources.map((s) => s.domain).filter(Boolean));
  const latestVer = detail.verifications[0];
  let reportBytes = 0;
  try {
    const stat = await NodeFSP.stat(NodePath.join(detail.session.artifactDir, "REPORT.md"));
    reportBytes = stat.size;
  } catch {
    reportBytes = 0;
  }
  const peakRss = detail.iterations.reduce((acc, it) => Math.max(acc, it.peakRssBytes ?? 0), 0);
  return {
    label,
    status: detail.session.status,
    elapsedSec: Number((elapsedMs / 1000).toFixed(1)),
    iterations: detail.session.currentIteration,
    sourcesAvailable: availableSources.length,
    sourcesRestricted: restrictedSources.length,
    distinctDomains: domains.size,
    findingsCurrent: currentFindings.length,
    findingsSuperseded: detail.findings.filter((f) => f.lifecycleStatus === "superseded").length,
    findingsRetracted: detail.findings.filter(
      (f) => f.lifecycleStatus === "retracted" || f.retired === true,
    ).length,
    supportedOrCorroborated: currentFindings.filter(
      (f) => f.evidenceState === "supported" || f.evidenceState === "corroborated",
    ).length,
    disputedOrInconclusive: currentFindings.filter(
      (f) => f.evidenceState === "disputed" || f.evidenceState === "inconclusive",
    ).length,
    contradictionsRecorded: currentFindings.filter(
      (f) => f.kind === "contradiction" || f.kind === "rejected_hypothesis",
    ).length,
    verificationPassed: latestVer?.overallPassed ?? false,
    verificationScore: latestVer?.aggregateScore ?? null,
    hardFailsCount: latestVer?.hardFailReasons.length ?? 0,
    cacheHits: detail.verifications.reduce((acc, v) => acc + (v.cacheHits ?? 0), 0),
    cacheMisses: detail.verifications.reduce((acc, v) => acc + (v.cacheMisses ?? 0), 0),
    inferenceDurationMs: detail.iterations.reduce(
      (acc, it) => acc + (it.inferenceDurationMs ?? 0),
      0,
    ),
    retrievalDurationMs: detail.iterations.reduce(
      (acc, it) => acc + (it.retrievalDurationMs ?? 0),
      0,
    ),
    verificationDurationMs: detail.iterations.reduce(
      (acc, it) => acc + (it.verificationDurationMs ?? 0),
      0,
    ),
    peakRssMiB: Number((peakRss / (1024 * 1024)).toFixed(1)),
    inputTokens: detail.session.totalInputTokens,
    outputTokens: detail.session.totalOutputTokens,
    reportBytes,
    restartRecovered,
    artifactDir: detail.session.artifactDir,
  };
}

/**
 * Workload 1: Generic Non-Research Offline Data Transformation + Report Generation.
 * Proves Persistent Mode core works with ZERO research tools, ZERO retrieval, ZERO citations,
 * and deterministic JSON/Markdown acceptance verification + restart recovery.
 */
async function runNonResearchDemo(outRoot: string) {
  const nrRoot = NodePath.join(outRoot, "non-research-offline");
  const nrArtDir = NodePath.join(nrRoot, "artifacts");
  const nrDb = NodePath.join(nrRoot, "non-research.sqlite");
  const inputCsv = NodePath.join(nrRoot, "wa_service_contracts.csv");
  await NodeFSP.mkdir(nrRoot, { recursive: true });
  await NodeFSP.writeFile(
    inputCsv,
    [
      "contract_id,city,segment,technicians,monthly_fee_usd,annual_inspections",
      "WA-101,Seattle,HVAC,6,1200,4",
      "WA-102,Bellevue,Fire,4,950,2",
      "WA-103,Tacoma,HVAC,8,1600,4",
      "WA-104,Spokane,Fire,3,750,2",
      "WA-105,Everett,HVAC,5,1100,4",
      "WA-106,Olympia,Fire,2,600,2",
    ].join("\n"),
    "utf8",
  );
  // Expected exact totals:
  // totalContracts = 6, totalMonthlyRevenueUsd = 6200, totalAnnualRevenueUsd = 74400
  // HVAC: 3 contracts, 19 technicians, monthly = 3900
  // Fire: 3 contracts, 9 technicians, monthly = 2300

  const startedAt = Date.now();
  let sessionId = "";
  let detail = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const svc = yield* PersistentModeService.PersistentModeService;
      const created = yield* svc.createSession({
        title: "Offline Data Transformation: WA Service Contracts",
        taskKind: "general",
        timeMode: "until_complete",
        executionPolicy: "offline",
        objective: [
          `Read the approved CSV file at ${inputCsv} using artifact_read.`,
          "Compute exact aggregate metrics across all rows and by segment (HVAC vs Fire).",
          "Write two deliverables inside the artifact directory using artifact_write:",
          "1) summary.json — valid JSON object containing exact numeric keys: totalContracts (6), totalTechnicians (28), totalMonthlyRevenueUsd (6200), totalAnnualRevenueUsd (74400), and segments (with HVAC monthlyRevenueUsd=3900 and Fire monthlyRevenueUsd=2300).",
          "2) REPORT.md — Markdown summary with headings '## Executive Totals' and '## Segment Breakdown' showing exact computed numbers (6200, 74400, 3900, 2300) and zero TBD placeholders.",
          "Track milestones with persistent_upsert_task and call persistent_request_verification when complete.",
        ].join(" "),
        acceptanceCriteria: [
          "summary.json is valid JSON containing totalContracts, totalTechnicians, totalMonthlyRevenueUsd, totalAnnualRevenueUsd, and segments",
          "Exact arithmetic matches input CSV (monthly total 6200, annual total 74400, HVAC 3900, Fire 2300)",
          "REPORT.md includes Executive Totals and Segment Breakdown sections with zero TBD placeholders",
        ],
        harnessId: "local_gateway",
        serverId: InferenceServerId.make("ollama"),
        approvedEndpointUrl: ENDPOINT,
        model: MODEL,
        artifactDir: nrArtDir,
        approvedInputPaths: [inputCsv],
        maxRuntimeMs: 10 * 60_000,
        maxIterationDurationMs: 3 * 60_000,
        maxIterations: 4,
        requiredDeliverables: [
          {
            relativePath: "summary.json",
            mustBeValidJson: true,
            jsonRequiredKeys: [
              "totalContracts",
              "totalTechnicians",
              "totalMonthlyRevenueUsd",
              "totalAnnualRevenueUsd",
              "segments",
            ],
            requiredSubstrings: ["6200", "74400", "3900", "2300"],
            forbiddenSubstrings: ["TBD", "TODO"],
            minBytes: 100,
          },
          {
            relativePath: "REPORT.md",
            requiredHeadings: ["Executive Totals", "Segment Breakdown"],
            requiredSubstrings: ["6200", "74400", "3900", "2300"],
            forbiddenSubstrings: ["TBD", "TODO"],
            minBytes: 180,
          },
        ],
      });
      sessionId = created.session.id;
      console.log(`[Non-Research worker_nr_1] Running iteration 1 (offline)...`);
      return (yield* svc.stepSessionOnce(sessionId)) ?? created;
    }).pipe(Effect.provide(makeLiveLocalEnv(nrDb, "worker_nr_1"))),
  );

  // If not completed in iter 1 (or force recovery projection regeneration check), exercise worker_nr_2
  let restartRecovered = false;
  if (detail.session.status === "active" || detail.session.status === "wrapping_up") {
    console.log(`[Non-Research] Simulating restart after iter 1 on worker_nr_2...`);
    await NodeFSP.rm(NodePath.join(nrArtDir, "EXECUTION_SUMMARY.md"), { force: true });
    detail = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* PersistentModeService.PersistentModeService;
        let latest = yield* svc.getSession(sessionId);
        restartRecovered = true;
        for (let i = 0; i < 3; i += 1) {
          if (latest.session.status !== "active" && latest.session.status !== "wrapping_up") break;
          console.log(`[Non-Research worker_nr_2] Running resumed iteration...`);
          latest = (yield* svc.stepSessionOnce(sessionId)) ?? latest;
        }
        return latest;
      }).pipe(Effect.provide(makeLiveLocalEnv(nrDb, "worker_nr_2"))),
    );
  }

  const files = await NodeFSP.readdir(nrArtDir);
  const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
  const result = {
    status: detail.session.status,
    elapsedSec,
    iterations: detail.session.currentIteration,
    verificationPassed: detail.verifications[0]?.overallPassed ?? false,
    verificationScore: detail.verifications[0]?.aggregateScore ?? null,
    verifiersUsed: detail.verifications[0]?.results.map((r) => r.verifierKind) ?? [],
    tasksCount: detail.tasks.length,
    restartRecovered,
    filesCreated: files,
    hasResearchArtifacts: files.includes("SOURCES.md") || files.includes("UNRESOLVED_QUESTIONS.md"),
    inputTokens: detail.session.totalInputTokens,
    outputTokens: detail.session.totalOutputTokens,
    artifactDir: nrArtDir,
  };
  console.log("[Non-Research Offline]", JSON.stringify(result));
  await NodeFSP.writeFile(
    NodePath.join(nrRoot, "NON_RESEARCH_RESULT.json"),
    JSON.stringify(result, null, 2),
    "utf8",
  );
  return result;
}

async function runResearchBenchmark(outRoot: string, evalMeta: OllamaModelMetadata) {
  // 1. SINGLE-TURN BASELINE
  const singleDir = NodePath.join(outRoot, "single-turn");
  const singleDb = NodePath.join(outRoot, "single-turn.sqlite");
  const singleStart = Date.now();
  const singleDetail = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const svc = yield* PersistentModeService.PersistentModeService;
      const created = yield* svc.createSession({
        title: "Single-Turn Baseline: WA HVAC-R & Fire Software",
        taskKind: "research",
        timeMode: "time_boxed",
        executionPolicy: "local_with_web",
        objective: ASSIGNMENT_OBJECTIVE,
        acceptanceCriteria: ACCEPTANCE_CRITERIA,
        initialQuestions: INITIAL_QUESTIONS,
        harnessId: "local_gateway",
        serverId: InferenceServerId.make("ollama"),
        approvedEndpointUrl: ENDPOINT,
        model: MODEL,
        evaluatorModel: EVALUATOR_MODEL,
        artifactDir: singleDir,
        maxRuntimeMs: 10 * 60_000,
        maxIterationDurationMs: 4 * 60_000,
        maxIterations: 1,
        minDistinctSources: 3,
        minDistinctDomains: 2,
      });
      return (yield* svc.stepSessionOnce(created.session.id)) ?? created;
    }).pipe(
      Effect.provide(
        makeLiveLocalEnv(singleDb, "worker_single_1", {
          evaluatorModelVersion: evalMeta.versionTag,
        }),
      ),
    ),
  );
  const singleSummary = await summarize(
    "Single-Turn Baseline",
    singleDetail,
    Date.now() - singleStart,
    false,
  );
  console.log("[Single-Turn]", JSON.stringify(singleSummary));

  // 2. PERSISTENT MODE (Lifecycle + Verdict Cache ON + Restart Recovery after Iter 1)
  const persDir = NodePath.join(outRoot, "persistent");
  const persDb = NodePath.join(outRoot, "persistent.sqlite");
  const persStart = Date.now();
  let persSessionId = "";
  let restartRecovered = false;

  let persDetail = await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      const svc = yield* PersistentModeService.PersistentModeService;
      const created = yield* svc.createSession({
        title: "Persistent Research: WA HVAC-R & Fire Software",
        taskKind: "research",
        timeMode: "until_complete",
        executionPolicy: "local_with_web",
        objective: ASSIGNMENT_OBJECTIVE,
        acceptanceCriteria: ACCEPTANCE_CRITERIA,
        initialQuestions: INITIAL_QUESTIONS,
        harnessId: "local_gateway",
        serverId: InferenceServerId.make("ollama"),
        approvedEndpointUrl: ENDPOINT,
        model: MODEL,
        evaluatorModel: EVALUATOR_MODEL,
        artifactDir: persDir,
        maxRuntimeMs: 30 * 60_000,
        maxIterationDurationMs: 4 * 60_000,
        maxIterations: MAX_ITERS,
        minDistinctSources: 3,
        minDistinctDomains: 2,
      });
      persSessionId = created.session.id;
      console.log(`[Persistent worker_pers_1] Running iteration 1...`);
      const latest = (yield* svc.stepSessionOnce(persSessionId)) ?? created;
      console.log(
        `[Persistent worker_pers_1] After iter ${latest.session.currentIteration}: status=${latest.session.status}, sources=${latest.sources.length}, currentFindings=${latest.findings.filter((f) => f.isCurrent !== false).length}/${latest.findings.length}, verPassed=${latest.verifications[0]?.overallPassed ?? false}, cache=${latest.verifications[0]?.cacheHits ?? 0}h/${latest.verifications[0]?.cacheMisses ?? 0}m`,
      );
      return latest;
    }).pipe(
      Effect.provide(
        makeLiveLocalEnv(persDb, "worker_pers_1", {
          evaluatorModelVersion: evalMeta.versionTag,
        }),
      ),
    ),
  );

  if (persDetail.session.status !== "completed" && persDetail.session.status !== "cancelled") {
    console.log(
      "[Persistent] Simulating process interruption after iter 1, deleting stale EXECUTION_SUMMARY.md, and booting worker_pers_2...",
    );
    await NodeFSP.rm(NodePath.join(persDir, "EXECUTION_SUMMARY.md"), { force: true });

    persDetail = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* PersistentModeService.PersistentModeService;
        let latest = yield* svc.getSession(persSessionId);
        if (latest.session.status === "paused_stalled") {
          yield* svc.steerSession({
            sessionId: persSessionId,
            instruction:
              "Finish addressing remaining disputed/inconclusive findings using their canonical IDs (or retract and update REPORT.md), ensure REPORT.md includes Limitations, and call persistent_request_verification.",
          });
          yield* svc.resumeSession(persSessionId);
          latest = yield* svc.getSession(persSessionId);
        }
        restartRecovered = true;
        for (let i = 0; i < MAX_ITERS - 1; i += 1) {
          if (latest.session.status !== "active" && latest.session.status !== "wrapping_up") break;
          console.log(`[Persistent worker_pers_2] Running resumed iteration...`);
          latest = (yield* svc.stepSessionOnce(persSessionId)) ?? latest;
          console.log(
            `[Persistent worker_pers_2] After iter ${latest.session.currentIteration}: status=${latest.session.status}, sources=${latest.sources.length}, currentFindings=${latest.findings.filter((f) => f.isCurrent !== false).length}/${latest.findings.length}, verPassed=${latest.verifications[0]?.overallPassed ?? false}, cache=${latest.verifications[0]?.cacheHits ?? 0}h/${latest.verifications[0]?.cacheMisses ?? 0}m`,
          );
        }
        return latest;
      }).pipe(
        Effect.provide(
          makeLiveLocalEnv(persDb, "worker_pers_2", {
            evaluatorModelVersion: evalMeta.versionTag,
          }),
        ),
      ),
    );
  }

  const persSummary = await summarize(
    "Persistent Mode (Lifecycle + Verdict Cache)",
    persDetail,
    Date.now() - persStart,
    restartRecovered,
  );
  console.log("[Persistent]", JSON.stringify(persSummary));

  // 3. DIRECT BEFORE-VS-AFTER VERDICT CACHING EQUIVALENCE BENCHMARK ON EXACT SAME FINAL STATE
  const cacheComparison = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* PersistentModeStore.PersistentModeStore;
      const finalDetail = yield* store.getSessionDetail(persSessionId);
      const passages = yield* store.listPassagesForSession(persSessionId);
      if (!finalDetail) return null;

      const completer = createApprovedLocalChatCompleter();
      const claimEvaluator = createLocalClaimEvaluator({
        endpointBaseUrl: ENDPOINT,
        model: EVALUATOR_MODEL,
        modelVersion: evalMeta.versionTag,
        independence: "independent_local_model",
        completer,
      });
      const artifactRes = yield* Effect.promise(() =>
        runArtifactVerifier({
          artifactDir: finalDetail.session.artifactDir,
          deliverables: finalDetail.session.config.verification.requiredDeliverables,
        }),
      );

      // Pass A: Uncached (simulates pre-caching evaluation on exact same final evidence)
      const uncachedStart = Date.now();
      const uncachedRes = yield* Effect.promise(() =>
        runEvidenceVerifier({
          detail: finalDetail,
          passages,
          deliverableTexts: artifactRes.deliverableTexts,
          claimEvaluator,
          verdictCache: undefined,
        }),
      );
      const uncachedMs = Date.now() - uncachedStart;

      // Pass B: Cached (against SQLite persistent_verdict_cache populated during the session)
      const cachedStart = Date.now();
      const cachedRes = yield* Effect.promise(() =>
        runEvidenceVerifier({
          detail: finalDetail,
          passages,
          deliverableTexts: artifactRes.deliverableTexts,
          claimEvaluator,
          verdictCache: {
            get: async (cacheKey) => {
              const hit = await Effect.runPromise(
                store.getVerdictCache(cacheKey, new Date().toISOString()),
              );
              return hit
                ? {
                    verdict: hit.verdict,
                    rationale: hit.rationale,
                    independence: hit.independence,
                  }
                : null;
            },
            put: async (entry) => {
              await Effect.runPromise(
                store.putVerdictCache({
                  ...entry,
                  sessionId: persSessionId,
                  nowIso: new Date().toISOString(),
                }),
              );
            },
          },
        }),
      );
      const cachedMs = Date.now() - cachedStart;

      return {
        uncachedDurationMs: uncachedMs,
        cachedDurationMs: cachedMs,
        speedupFactor: cachedMs > 0 ? Number((uncachedMs / cachedMs).toFixed(1)) : uncachedMs,
        uncachedPassed: uncachedRes.passed,
        cachedPassed: cachedRes.passed,
        uncachedScore: uncachedRes.score ?? null,
        cachedScore: cachedRes.score ?? null,
        uncachedHardFails: uncachedRes.failures.filter((f) => f.hardFail).length,
        cachedHardFails: cachedRes.failures.filter((f) => f.hardFail).length,
        cachedHits: cachedRes.cacheHits ?? 0,
        cachedMisses: cachedRes.cacheMisses ?? 0,
        outcomesIdentical:
          uncachedRes.passed === cachedRes.passed &&
          uncachedRes.score === cachedRes.score &&
          uncachedRes.failures.filter((f) => f.hardFail).length ===
            cachedRes.failures.filter((f) => f.hardFail).length,
      };
    }).pipe(Effect.provide(makeLiveLocalEnv(persDb, "worker_cache_check"))),
  );
  console.log("[Verdict Cache Proof]", JSON.stringify(cacheComparison));

  return { singleSummary, persSummary, cacheComparison };
}

async function main() {
  await NodeFSP.mkdir(OUTPUT_ROOT, { recursive: true });
  const [execMeta, evalMeta] = await Promise.all([
    inspectOllamaModel(MODEL),
    inspectOllamaModel(EVALUATOR_MODEL),
  ]);
  const routingReceipt = {
    generatedAt: new Date().toISOString(),
    endpoint: ENDPOINT,
    provider: "ollama",
    externalAiSpendUsd: 0,
    retrievalSpendUsd: 0,
    executorModel: execMeta,
    auxiliaryEvaluatorModel: {
      ...evalMeta,
      independence: MODEL !== EVALUATOR_MODEL ? "independent_local_model" : "same_model_isolated",
      disclosed: true,
    },
  };
  await NodeFSP.writeFile(
    NodePath.join(OUTPUT_ROOT, "LOCAL_ROUTING_RECEIPT.json"),
    JSON.stringify(routingReceipt, null, 2),
    "utf8",
  );
  console.log("[Routing Receipt]", JSON.stringify(routingReceipt));

  let nonResearchResult: Awaited<ReturnType<typeof runNonResearchDemo>> | null = null;
  let researchResult: Awaited<ReturnType<typeof runResearchBenchmark>> | null = null;

  if (SUITE === "all" || SUITE === "non_research") {
    nonResearchResult = await runNonResearchDemo(OUTPUT_ROOT);
  }
  if (SUITE === "all" || SUITE === "research") {
    researchResult = await runResearchBenchmark(OUTPUT_ROOT, evalMeta);
  }

  if (researchResult) {
    const { singleSummary, persSummary, cacheComparison } = researchResult;
    const comparisonMd = [
      `# Phase 1A Quality & Caching Benchmark — Live Local Inference`,
      "",
      `- **Executor Model:** \`${execMeta.model}\` (quant=${execMeta.quantizationLevel ?? "unavailable"}, params=${execMeta.parameterSize ?? "unavailable"}, ctx=${execMeta.contextLength ?? "unavailable"}) at \`${ENDPOINT}\``,
      `- **Auxiliary Evaluator Model:** \`${evalMeta.model}\` (quant=${evalMeta.quantizationLevel ?? "unavailable"}, independence=\`${MODEL !== EVALUATOR_MODEL ? "independent_local_model" : "same_model_isolated"}\`)`,
      `- **External AI Spend:** $0.00 | **Search Spend:** $0.00 (\`duckduckgo_html\`)`,
      `- **Restart Recovery Exercised:** ${persSummary.restartRecovered ? "Yes" : "No"}`,
      "",
      "## Single-Turn vs. Persistent Mode (Washington HVAC-R & Fire/Life Safety)",
      "| Metric | Single-Turn Baseline | Persistent Mode (Lifecycle + Cache) |",
      "|---|---:|---:|",
      `| Final Status | \`${singleSummary.status}\` | \`${persSummary.status}\` |`,
      `| Elapsed Time (s) | ${singleSummary.elapsedSec}s | ${persSummary.elapsedSec}s |`,
      `| Iterations Executed | ${singleSummary.iterations} | ${persSummary.iterations} |`,
      `| Distinct Available Sources / Restricted | ${singleSummary.sourcesAvailable} / ${singleSummary.sourcesRestricted} | ${persSummary.sourcesAvailable} / ${persSummary.sourcesRestricted} |`,
      `| Distinct Domains | ${singleSummary.distinctDomains} | ${persSummary.distinctDomains} |`,
      `| Current Active Findings (Superseded / Retracted) | ${singleSummary.findingsCurrent} (${singleSummary.findingsSuperseded} / ${singleSummary.findingsRetracted}) | ${persSummary.findingsCurrent} (${persSummary.findingsSuperseded} / ${persSummary.findingsRetracted}) |`,
      `| Supported / Corroborated (Evaluator) | ${singleSummary.supportedOrCorroborated} | ${persSummary.supportedOrCorroborated} |`,
      `| Disputed / Inconclusive | ${singleSummary.disputedOrInconclusive} | ${persSummary.disputedOrInconclusive} |`,
      `| Contradictions Recorded | ${singleSummary.contradictionsRecorded} | ${persSummary.contradictionsRecorded} |`,
      `| Verification Passed / Score | ${singleSummary.verificationPassed ? "PASS" : "FAIL"} (${singleSummary.verificationScore ?? "n/a"}) | ${persSummary.verificationPassed ? "PASS" : "FAIL"} (${persSummary.verificationScore ?? "n/a"}) |`,
      `| Hard Verification Failures | ${singleSummary.hardFailsCount} | ${persSummary.hardFailsCount} |`,
      `| Verdict Cache (Hits / Misses) | ${singleSummary.cacheHits} / ${singleSummary.cacheMisses} | ${persSummary.cacheHits} / ${persSummary.cacheMisses} |`,
      `| Measured Durations (inf / ret / ver ms) | ${singleSummary.inferenceDurationMs} / ${singleSummary.retrievalDurationMs} / ${singleSummary.verificationDurationMs} | ${persSummary.inferenceDurationMs} / ${persSummary.retrievalDurationMs} / ${persSummary.verificationDurationMs} |`,
      `| Peak Process RSS (MiB) | ${singleSummary.peakRssMiB} | ${persSummary.peakRssMiB} |`,
      `| Local Tokens (in / out) | ${singleSummary.inputTokens} / ${singleSummary.outputTokens} | ${persSummary.inputTokens} / ${persSummary.outputTokens} |`,
      `| REPORT.md Size (bytes) | ${singleSummary.reportBytes} | ${persSummary.reportBytes} |`,
      "",
      ...(cacheComparison
        ? [
            "## Verdict Caching Before-vs-After Proof (Exact Same Final Evidence)",
            `- **Uncached Evaluation Duration:** ${cacheComparison.uncachedDurationMs}ms (passed=${cacheComparison.uncachedPassed}, score=${cacheComparison.uncachedScore}, hardFails=${cacheComparison.uncachedHardFails})`,
            `- **Cached Evaluation Duration:** ${cacheComparison.cachedDurationMs}ms (passed=${cacheComparison.cachedPassed}, score=${cacheComparison.cachedScore}, hardFails=${cacheComparison.cachedHardFails}, hits=${cacheComparison.cachedHits}, misses=${cacheComparison.cachedMisses})`,
            `- **Speedup:** ${cacheComparison.speedupFactor}x`,
            `- **Outcomes Identical:** ${cacheComparison.outcomesIdentical ? "YES" : "NO"}`,
            "",
          ]
        : []),
      ...(nonResearchResult
        ? [
            "## Non-Research Offline Workload Proof",
            `- **Status:** \`${nonResearchResult.status}\` (${nonResearchResult.elapsedSec}s, ${nonResearchResult.iterations} iter(s), passed=${nonResearchResult.verificationPassed}, score=${nonResearchResult.verificationScore})`,
            `- **Verifiers Used:** \`${nonResearchResult.verifiersUsed.join(", ")}\``,
            `- **Research Artifacts Created:** ${nonResearchResult.hasResearchArtifacts ? "YES (bug!)" : "NO (cleanly decoupled)"}`,
            `- **Files Created:** ${nonResearchResult.filesCreated.join(", ")}`,
            "",
          ]
        : []),
    ].join("\n");

    await NodeFSP.writeFile(
      NodePath.join(OUTPUT_ROOT, "BENCHMARK_COMPARISON.md"),
      comparisonMd,
      "utf8",
    );
    console.log(
      `\nWrote benchmark comparison to ${NodePath.join(OUTPUT_ROOT, "BENCHMARK_COMPARISON.md")}`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  NodeProcess.exit(1);
});
