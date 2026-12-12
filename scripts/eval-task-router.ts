#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off preferSchemaOverJson:off - Standalone CLI script for evaluating TaskModelRouter against JSONL holdout sets.
/**
 * Reproducible JEV Holdout Eval CLI for Alstead Workshop's `TaskModelRouter`.
 *
 * Usage:
 *   node scripts/eval-task-router.ts --set <path.jsonl> [--mode heuristic|local] [--url http://127.0.0.1:11434/v1] [--model <id>] [--limit N] [--json-only]
 *
 * Supported JSONL row fields:
 * - `prompt` | `message` | `user_message` | `input`: string
 * - `expected` | `tier` | `gold` | `expectedTier`: "nano" | "fast" | "balanced" | "frontier"
 * - `allowed` | `allowedTiers`: optional array of allowed tiers (defaults to `[expected]`)
 * - `stakes` | `seriousStakes` | `serious_stakes` | `highStakes`: optional boolean
 * - `history`: optional array of `{ role: "user" | "assistant" | "system", content: string }`
 * - `hasImageAttachments`: optional boolean
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import {
  DEFAULT_TASK_ROUTING_POLICY,
  InferenceServerId,
  JEV_TIERS,
  type InferenceServerSnapshot,
  type JevTier,
  type RoutingReceipt,
  type TaskRoutingHistoryTurn,
  type TaskRoutingPolicy,
} from "@t3tools/contracts";

type RouterModule = {
  readonly TIER_ORDER: Record<JevTier, number>;
  readonly routeTaskWithJev: (
    input: {
      readonly prompt: string;
      readonly history?: ReadonlyArray<TaskRoutingHistoryTurn>;
      readonly hasImageAttachments?: boolean;
    },
    context: {
      readonly policy: TaskRoutingPolicy;
      readonly servers: ReadonlyArray<InferenceServerSnapshot>;
      readonly scorerConfig?: {
        readonly baseUrl: string;
        readonly model: string;
        readonly timeoutMs?: number;
        readonly earlyStop?: number;
        readonly reasoningEffort?: "none" | "low" | "medium" | "high" | null;
      };
    },
  ) => Promise<RoutingReceipt>;
};

export interface EvalCliOptions {
  readonly setPath: string;
  readonly mode: "heuristic" | "local";
  readonly url: string;
  readonly model: string;
  readonly limit?: number;
  readonly jsonOnly: boolean;
}

export interface EvalCase {
  readonly id: string;
  readonly prompt: string;
  readonly expectedTier: JevTier;
  readonly allowedTiers: ReadonlyArray<JevTier>;
  readonly seriousStakes: boolean;
  readonly history?: ReadonlyArray<TaskRoutingHistoryTurn>;
  readonly hasImageAttachments?: boolean;
}

export interface EvalCaseOutcome {
  readonly id: string;
  readonly expectedTier: JevTier;
  readonly allowedTiers: ReadonlyArray<JevTier>;
  readonly predictedTier: JevTier;
  readonly decidedLane: RoutingReceipt["decidedLane"];
  readonly scorerMode: RoutingReceipt["scorerMode"];
  readonly exactMatch: boolean;
  readonly allowedMatch: boolean;
  readonly underRouted: boolean;
  readonly overRouted: boolean;
  readonly seriousStakes: boolean;
  readonly stakesTriggered: boolean;
  readonly stakesCaught: boolean;
  readonly latencyMs: number;
  readonly fallbackNote?: string;
}

export interface EvalSummary {
  readonly setPath: string;
  readonly mode: "heuristic" | "local";
  readonly url?: string;
  readonly model?: string;
  readonly total: number;
  readonly exactCorrect: number;
  readonly exactAccuracy: number;
  readonly allowedCorrect: number;
  readonly allowedAccuracy: number;
  readonly underRouted: number;
  readonly underRoutingRate: number;
  readonly overRouted: number;
  readonly overRoutingRate: number;
  readonly seriousStakesTotal: number;
  readonly seriousStakesCaught: number;
  readonly seriousStakesFlagged: number;
  readonly seriousStakesCaughtRate: number | null;
  readonly scorerFallbacks: number;
  readonly latencyMs: {
    readonly min: number;
    readonly p50: number;
    readonly p95: number;
    readonly max: number;
    readonly mean: number;
  };
  readonly perTier: Record<
    JevTier,
    {
      readonly total: number;
      readonly exactCorrect: number;
      readonly allowedCorrect: number;
      readonly underRouted: number;
      readonly overRouted: number;
    }
  >;
}

const USAGE = `Usage:
  node scripts/eval-task-router.ts --set <path.jsonl> [--mode heuristic|local] [--url http://127.0.0.1:11434/v1] [--model <id>] [--limit N] [--json-only]`;

function isJevTier(value: unknown): value is JevTier {
  return typeof value === "string" && (JEV_TIERS as ReadonlyArray<string>).includes(value);
}

export function parseEvalCliArgs(argv: ReadonlyArray<string>): EvalCliOptions {
  let setPath = "";
  let mode: "heuristic" | "local" = "heuristic";
  let url = "http://127.0.0.1:11434/v1";
  let model = "qwen3.5:9b";
  let limit: number | undefined;
  let jsonOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    const next = argv[i + 1];
    switch (arg) {
      case "--set": {
        if (!next) throw new Error("Missing value for --set <path.jsonl>");
        setPath = next;
        i += 1;
        break;
      }
      case "--mode": {
        if (next !== "heuristic" && next !== "local") {
          throw new Error(`Invalid --mode "${next ?? ""}". Expected "heuristic" or "local".`);
        }
        mode = next;
        i += 1;
        break;
      }
      case "--url": {
        if (!next) throw new Error("Missing value for --url");
        url = next;
        i += 1;
        break;
      }
      case "--model": {
        if (!next) throw new Error("Missing value for --model");
        model = next;
        i += 1;
        break;
      }
      case "--limit": {
        const parsed = Number(next);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid --limit "${next ?? ""}". Expected a positive integer.`);
        }
        limit = parsed;
        i += 1;
        break;
      }
      case "--json-only": {
        jsonOnly = true;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
    }
  }

  if (!setPath.trim()) {
    throw new Error(`Missing required --set <path.jsonl> argument.\n${USAGE}`);
  }

  return {
    setPath,
    mode,
    url,
    model,
    ...(limit !== undefined ? { limit } : {}),
    jsonOnly,
  };
}

export function parseHoldoutJsonl(content: string, limit?: number): ReadonlyArray<EvalCase> {
  const cases: Array<EvalCase> = [];
  const lines = content.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const trimmed = lines[lineIdx]?.trim() ?? "";
    if (!trimmed) continue;
    const raw = JSON.parse(trimmed) as Record<string, unknown>;
    const promptCandidate = raw.prompt ?? raw.message ?? raw.user_message ?? raw.input;
    if (typeof promptCandidate !== "string" || promptCandidate.trim() === "") {
      throw new Error(`Line ${lineIdx + 1}: missing non-empty prompt/message field.`);
    }

    const expectedCandidate =
      raw.expected_tier ?? raw.expected ?? raw.tier ?? raw.gold ?? raw.expectedTier;
    const rawAllowed = raw.allowed_tiers ?? raw.allowed ?? raw.allowedTiers;
    const allowedTiers: Array<JevTier> = Array.isArray(rawAllowed)
      ? rawAllowed.filter(isJevTier)
      : [];

    const expectedTier: JevTier = isJevTier(expectedCandidate)
      ? expectedCandidate
      : (allowedTiers[0] ?? "balanced");
    if (allowedTiers.length === 0) {
      allowedTiers.push(expectedTier);
    } else if (!allowedTiers.includes(expectedTier)) {
      allowedTiers.unshift(expectedTier);
    }

    const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
    const hasSeriousTag = rawTags.some(
      (tag) => typeof tag === "string" && /serious|stakes|high_stakes|safety|medical/i.test(tag),
    );
    const seriousStakes =
      raw.stakes === true ||
      raw.seriousStakes === true ||
      raw.serious_stakes === true ||
      raw.highStakes === true ||
      hasSeriousTag ||
      (typeof raw.stakes === "string" && raw.stakes.trim() !== "" && raw.stakes !== "none") ||
      (Array.isArray(raw.stakesCategories) && raw.stakesCategories.length > 0);

    const rawHistory = raw.history;
    const history: Array<TaskRoutingHistoryTurn> | undefined = Array.isArray(rawHistory)
      ? rawHistory.flatMap((turn): Array<TaskRoutingHistoryTurn> => {
          if (typeof turn !== "object" || turn === null) return [];
          const record = turn as Record<string, unknown>;
          const role =
            record.role === "assistant" || record.role === "system" ? record.role : "user";
          return typeof record.content === "string" ? [{ role, content: record.content }] : [];
        })
      : undefined;

    const id =
      typeof raw.id === "string" && raw.id.trim() !== ""
        ? raw.id.trim()
        : `case_${String(cases.length + 1).padStart(4, "0")}`;

    cases.push({
      id,
      prompt: promptCandidate,
      expectedTier,
      allowedTiers,
      seriousStakes,
      ...(history !== undefined && history.length > 0 ? { history } : {}),
      ...(raw.hasImageAttachments === true ? { hasImageAttachments: true } : {}),
    });

    if (limit !== undefined && cases.length >= limit) break;
  }

  return cases;
}

export function percentile(sortedValues: ReadonlyArray<number>, p: number): number {
  if (sortedValues.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, p));
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(clamped * sortedValues.length) - 1),
  );
  return Number((sortedValues[index] ?? 0).toFixed(2));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function formatPct(rate: number | null): string {
  if (rate === null) return "n/a";
  return `${(rate * 100).toFixed(1)}%`;
}

export function summarizeOutcomes(
  options: EvalCliOptions,
  outcomes: ReadonlyArray<EvalCaseOutcome>,
): EvalSummary {
  const total = outcomes.length;
  const exactCorrect = outcomes.filter((o) => o.exactMatch).length;
  const allowedCorrect = outcomes.filter((o) => o.allowedMatch).length;
  const underRouted = outcomes.filter((o) => o.underRouted).length;
  const overRouted = outcomes.filter((o) => o.overRouted).length;
  const stakesCases = outcomes.filter((o) => o.seriousStakes);
  const seriousStakesCaught = stakesCases.filter((o) => o.stakesCaught).length;
  const seriousStakesFlagged = stakesCases.filter((o) => o.stakesTriggered).length;
  const scorerFallbacks = outcomes.filter((o) => o.fallbackNote !== undefined).length;

  const sortedLatencies = outcomes.map((o) => o.latencyMs).toSorted((a, b) => a - b);
  const meanLatency =
    total > 0 ? Number((sortedLatencies.reduce((sum, v) => sum + v, 0) / total).toFixed(2)) : 0;

  const perTier = Object.fromEntries(
    JEV_TIERS.map((tier) => {
      const subset = outcomes.filter((o) => o.expectedTier === tier);
      return [
        tier,
        {
          total: subset.length,
          exactCorrect: subset.filter((o) => o.exactMatch).length,
          allowedCorrect: subset.filter((o) => o.allowedMatch).length,
          underRouted: subset.filter((o) => o.underRouted).length,
          overRouted: subset.filter((o) => o.overRouted).length,
        },
      ];
    }),
  ) as EvalSummary["perTier"];

  return {
    setPath: options.setPath,
    mode: options.mode,
    ...(options.mode === "local" ? { url: options.url, model: options.model } : {}),
    total,
    exactCorrect,
    exactAccuracy: total > 0 ? round4(exactCorrect / total) : 0,
    allowedCorrect,
    allowedAccuracy: total > 0 ? round4(allowedCorrect / total) : 0,
    underRouted,
    underRoutingRate: total > 0 ? round4(underRouted / total) : 0,
    overRouted,
    overRoutingRate: total > 0 ? round4(overRouted / total) : 0,
    seriousStakesTotal: stakesCases.length,
    seriousStakesCaught,
    seriousStakesFlagged,
    seriousStakesCaughtRate:
      stakesCases.length > 0 ? round4(seriousStakesCaught / stakesCases.length) : null,
    scorerFallbacks,
    latencyMs: {
      min: sortedLatencies[0] ?? 0,
      p50: percentile(sortedLatencies, 0.5),
      p95: percentile(sortedLatencies, 0.95),
      max: sortedLatencies[sortedLatencies.length - 1] ?? 0,
      mean: meanLatency,
    },
    perTier,
  };
}

export function formatSummaryTable(summary: EvalSummary): string {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ["Dataset", summary.setPath],
    [
      "Mode",
      summary.mode === "local"
        ? `local (${summary.model ?? "default"} @ ${summary.url ?? ""})`
        : "heuristic (Stage 1 <1ms)",
    ],
    ["Cases Evaluated", String(summary.total)],
    [
      "Allowed Accuracy",
      `${formatPct(summary.allowedAccuracy)} (${summary.allowedCorrect}/${summary.total})`,
    ],
    [
      "Exact Accuracy",
      `${formatPct(summary.exactAccuracy)} (${summary.exactCorrect}/${summary.total})`,
    ],
    [
      "Under-Routing",
      `${formatPct(summary.underRoutingRate)} (${summary.underRouted}/${summary.total})`,
    ],
    [
      "Over-Routing",
      `${formatPct(summary.overRoutingRate)} (${summary.overRouted}/${summary.total})`,
    ],
    [
      "Serious Stakes Caught",
      summary.seriousStakesTotal > 0
        ? `${formatPct(summary.seriousStakesCaughtRate)} (${summary.seriousStakesCaught}/${summary.seriousStakesTotal}, guard-flagged: ${summary.seriousStakesFlagged})`
        : "n/a (0 serious-stakes cases)",
    ],
    [
      "Latency (p50 / p95)",
      `${summary.latencyMs.p50.toFixed(2)} ms / ${summary.latencyMs.p95.toFixed(2)} ms (mean ${summary.latencyMs.mean.toFixed(2)} ms)`,
    ],
    ["Scorer Fallbacks", String(summary.scorerFallbacks)],
  ];

  const keyWidth = Math.max(...rows.map(([k]) => k.length));
  const valWidth = Math.max(...rows.map(([, v]) => v.length));
  const border = `+-${"-".repeat(keyWidth)}-+-${"-".repeat(valWidth)}-+`;
  const lines = [
    border,
    `| ${"Metric".padEnd(keyWidth)} | ${"Value".padEnd(valWidth)} |`,
    border,
    ...rows.map(([k, v]) => `| ${k.padEnd(keyWidth)} | ${v.padEnd(valWidth)} |`),
    border,
  ];
  return lines.join("\n");
}

async function loadRouterModule(): Promise<RouterModule> {
  const moduleUrl = new URL("../apps/server/src/inference/TaskModelRouter.ts", import.meta.url);
  return (await import(moduleUrl.href)) as RouterModule;
}

async function run(): Promise<void> {
  const options = parseEvalCliArgs(process.argv.slice(2));
  const resolvedPath = NodePath.resolve(options.setPath);
  const rawContent = NodeFS.readFileSync(resolvedPath, "utf8");
  const cases = parseHoldoutJsonl(rawContent, options.limit);
  const router = await loadRouterModule();

  const evalServerId = InferenceServerId.make("eval-local");
  const evalServers: ReadonlyArray<InferenceServerSnapshot> = [
    {
      id: evalServerId,
      displayName: "Eval Local Server",
      baseUrl: options.url,
      enabled: true,
      status: "ready",
      checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      engine: "Ollama",
      onThisComputer: true,
      models: [
        { id: options.model, sizeBytes: 5_200_000_000, quantization: "Q4_K_M" },
        { id: "qwen3-coder:30b", sizeBytes: 18_500_000_000, quantization: "Q4_K_M" },
        { id: "deepseek-r1:70b", sizeBytes: 42_000_000_000, quantization: "Q4_K_M" },
      ],
    },
  ];

  const policy: TaskRoutingPolicy = {
    ...DEFAULT_TASK_ROUTING_POLICY,
    enabled: true,
    mode: "auto-jev",
    useLocalLogprobScorer: options.mode === "local",
    stakesGuardEnabled: true,
  };

  const outcomes: Array<EvalCaseOutcome> = [];
  for (const item of cases) {
    const started = performance.now();
    const receipt = await router.routeTaskWithJev(
      {
        prompt: item.prompt,
        ...(item.history !== undefined ? { history: item.history } : {}),
        ...(item.hasImageAttachments === true ? { hasImageAttachments: true } : {}),
      },
      {
        policy,
        servers: evalServers,
        ...(options.mode === "local"
          ? {
              scorerConfig: {
                baseUrl: options.url,
                model: options.model,
                reasoningEffort: "none",
              },
            }
          : {}),
      },
    );
    const elapsedMs = Number(Math.max(0, performance.now() - started).toFixed(2));
    const predictedOrder = router.TIER_ORDER[receipt.tier];
    const allowedOrders = item.allowedTiers.map((t) => router.TIER_ORDER[t]);
    const minAllowed = Math.min(...allowedOrders);
    const maxAllowed = Math.max(...allowedOrders);
    const exactMatch = receipt.tier === item.expectedTier;
    const allowedMatch = item.allowedTiers.includes(receipt.tier);
    const underRouted = predictedOrder < minAllowed;
    const overRouted = predictedOrder > maxAllowed;
    const stakesCaught =
      !item.seriousStakes || receipt.stakesTriggered || receipt.tier === "frontier";

    outcomes.push({
      id: item.id,
      expectedTier: item.expectedTier,
      allowedTiers: item.allowedTiers,
      predictedTier: receipt.tier,
      decidedLane: receipt.decidedLane,
      scorerMode: receipt.scorerMode,
      exactMatch,
      allowedMatch,
      underRouted,
      overRouted,
      seriousStakes: item.seriousStakes,
      stakesTriggered: receipt.stakesTriggered,
      stakesCaught,
      latencyMs: elapsedMs,
      ...(receipt.fallbackNote !== undefined ? { fallbackNote: receipt.fallbackNote } : {}),
    });
  }

  const summary = summarizeOutcomes(options, outcomes);
  if (!options.jsonOnly) {
    console.log(formatSummaryTable(summary));
    console.log("");
  }
  console.log(JSON.stringify(summary, null, 2));
}

const isMain =
  typeof process.argv[1] === "string" &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`eval-task-router error: ${message}`);
    process.exit(1);
  });
}
