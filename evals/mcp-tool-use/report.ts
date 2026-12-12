// @effect-diagnostics nodeBuiltinImport:off
/**
 * The numbers that decide whether a tool profile is worth adopting: prompt tokens, tool-call
 * validity, empty replies and time to first token, per harness and tool profile. Every run writes
 * one `report.json`; `pnpm mcp-tool-use:report <run dir>...` puts several side by side.
 *
 *   pnpm mcp-tool-use:report runs/pi-full runs/pi-lean runs/opencode-full ...
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { localStats, type LocalStats } from "./harness-metrics.ts";

export type RunReport = {
  readonly harness: string;
  readonly toolProfile: string;
  readonly model: string;
  /** The model server's address, without credentials or query. */
  readonly modelServer: string | undefined;
  readonly commit: string;
  readonly cases: number;
  /** Share of finished samples that passed their graders; undefined when none finished. */
  readonly passRate: number | undefined;
  /** The same numbers per case, so a comparison can use only the cases both runs finished. */
  readonly byCase: Readonly<Record<string, CaseStats>>;
} & LocalStats;

/** One case's numbers in a run. */
export type CaseStats = {
  /** Finished samples. */
  readonly samples: number;
  /** Mean prompt tokens of the samples' first requests. */
  readonly firstRequestPromptTokens: number | undefined;
  readonly calls: number;
  /** Calls that were not JSON, named a tool the harness had not declared, failed the schema, or were code that did not parse. */
  readonly invalid: number;
  readonly emptyReplies: number;
  readonly modelCalls: number;
};

const caseStats = (stats: LocalStats): CaseStats => ({
  samples: stats.samples - stats.errors,
  firstRequestPromptTokens: stats.promptTokens.firstRequestMean,
  calls: stats.validity.calls,
  invalid:
    stats.validity.malformedJson +
    stats.validity.unknownTool +
    stats.validity.schemaInvalid +
    stats.validity.codeErrors,
  emptyReplies: stats.emptyReplies,
  modelCalls: stats.modelCalls,
});

/** The model server address as a report may show it: no user, password or query. */
export const displayServer = (baseUrl: string | undefined) => {
  if (baseUrl === undefined) return undefined;
  try {
    const url = new URL(baseUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "(unparsed address)";
  }
};

/** The parts of a model server address an error message must not show: user, password, query values. */
export const addressSecrets = (baseUrl: string | undefined): ReadonlyArray<string> => {
  if (baseUrl === undefined) return [];
  try {
    const url = new URL(baseUrl);
    const parts = [url.username, url.password, ...url.searchParams.values()];
    const decoded = (part: string) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    };
    return parts.flatMap((part) => [part, decoded(part)]).filter((part) => part !== "");
  } catch {
    return [];
  }
};

type Row = Parameters<typeof localStats>[0][number] & { readonly id: string };

export const runReport = (
  meta: Pick<RunReport, "harness" | "toolProfile" | "model" | "commit"> & {
    readonly baseUrl: string | undefined;
  },
  rows: ReadonlyArray<Row>,
): RunReport => {
  const stats = localStats(rows);
  const finished = stats.samples - stats.errors;
  return {
    harness: meta.harness,
    toolProfile: meta.toolProfile,
    model: meta.model,
    modelServer: displayServer(meta.baseUrl),
    commit: meta.commit,
    cases: new Set(rows.map((row) => row.id)).size,
    passRate: finished === 0 ? undefined : stats.passed / finished,
    byCase: Object.fromEntries(
      [...Map.groupBy(rows, (row) => row.id)].map(([id, group]) => [
        id,
        caseStats(localStats(group)),
      ]),
    ),
    ...stats,
  };
};

const fixed = (value: number | undefined, digits = 0) =>
  value === undefined ? "-" : value.toFixed(digits);
const percent = (value: number | undefined) =>
  value === undefined ? "-" : `${(value * 100).toFixed(1)}%`;

/** One table row per run, sorted by harness then profile. */
export const reportTable = (reports: ReadonlyArray<RunReport>) => [
  "| Harness | Tool profile | Model | Samples | Pass | Prompt tokens, first request | Prompt tokens per call | Valid tool calls | Invalid (JSON / unknown / schema / code) | Empty replies | TTFT first request (s) | TTFT median (s) |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...reports
    .toSorted(
      (a, b) =>
        a.harness.localeCompare(b.harness) ||
        a.toolProfile.localeCompare(b.toolProfile) ||
        a.model.localeCompare(b.model),
    )
    .map(
      (report) =>
        `| ${report.harness} | ${report.toolProfile} | ${report.model} | ${report.samples - report.errors}${report.errors > 0 ? ` (+${report.errors} errored)` : ""} | ${percent(report.passRate)} | ${fixed(report.promptTokens.firstRequestMean)} | ${fixed(report.promptTokens.perCallMean)} | ${percent(report.validity.validRate)} of ${report.validity.calls} | ${report.validity.malformedJson} / ${report.validity.unknownTool} / ${report.validity.schemaInvalid} / ${report.validity.codeErrors} | ${report.emptyReplies} | ${fixed(report.ttftSeconds.firstRequestMedian, 2)} | ${fixed(report.ttftSeconds.allMedian, 2)} |`,
    ),
];

/** Below these, one call or one case moves the numbers too far to call a verdict. */
const MIN_SHARED_CASES = 5;
const MIN_TOOL_CALLS = 30;

const meanOf = (values: ReadonlyArray<number>) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/**
 * For each harness and model with both a full and a lean run: the change in first-request prompt
 * tokens and in tool-call validity, over the cases both runs finished. A lean run skips cases whose
 * prior turns call a tool it leaves out, and adaptive sampling gives some cases a third sample, so
 * whole-run means would compare different work. Each shared case weighs the same.
 *
 * Lean holds only when tokens drop and validity does not; with fewer than MIN_SHARED_CASES shared
 * cases or MIN_TOOL_CALLS tool calls on either side the verdict is "too few samples".
 */
export const profileComparison = (reports: ReadonlyArray<RunReport>) =>
  [...Map.groupBy(reports, (report) => `${report.harness}\u0000${report.model}`).values()].flatMap(
    (group) => {
      const full = group.find((report) => report.toolProfile === "full");
      const lean = group.find((report) => report.toolProfile === "lean");
      if (full === undefined || lean === undefined) return [];
      const measured = (report: RunReport, id: string) => {
        const stats = report.byCase[id];
        return stats !== undefined &&
          stats.samples > 0 &&
          stats.firstRequestPromptTokens !== undefined &&
          stats.firstRequestPromptTokens > 0
          ? stats
          : undefined;
      };
      const ids = new Set([...Object.keys(full.byCase), ...Object.keys(lean.byCase)]);
      const pairs = [...ids].toSorted().flatMap((id) => {
        const before = measured(full, id);
        const after = measured(lean, id);
        return before && after ? [{ before, after }] : [];
      });
      const total = (side: "before" | "after", key: keyof CaseStats) =>
        pairs.reduce((sum, pair) => sum + (pair[side][key] ?? 0), 0);
      const tokens = (side: "before" | "after") =>
        pairs.length === 0
          ? undefined
          : meanOf(pairs.map((pair) => pair[side].firstRequestPromptTokens ?? 0));
      const before = tokens("before");
      const after = tokens("after");
      const tokenChange =
        before === undefined || after === undefined ? undefined : (after - before) / before;
      const perCase = pairs.map(
        ({ before, after }) =>
          ((after.firstRequestPromptTokens ?? 0) - (before.firstRequestPromptTokens ?? 0)) /
          (before.firstRequestPromptTokens ?? 1),
      );
      const rate = (side: "before" | "after") => {
        const calls = total(side, "calls");
        return calls === 0 ? undefined : 1 - total(side, "invalid") / calls;
      };
      const fullValid = rate("before");
      const leanValid = rate("after");
      const validityChange =
        fullValid === undefined || leanValid === undefined ? undefined : leanValid - fullValid;
      const emptyRate = (side: "before" | "after") => {
        const calls = total(side, "modelCalls");
        return calls === 0 ? undefined : total(side, "emptyReplies") / calls;
      };
      const fullEmpty = emptyRate("before");
      const leanEmpty = emptyRate("after");
      const leanHolds =
        tokenChange !== undefined &&
        tokenChange < 0 &&
        validityChange !== undefined &&
        validityChange >= 0;
      const tooFew =
        pairs.length < MIN_SHARED_CASES ||
        total("before", "calls") < MIN_TOOL_CALLS ||
        total("after", "calls") < MIN_TOOL_CALLS;
      return [
        {
          harness: full.harness,
          model: full.model,
          sharedCases: pairs.length,
          /** Cases only one of the two runs finished, left out of every number here. */
          unsharedCases: ids.size - pairs.length,
          samples: { full: total("before", "samples"), lean: total("after", "samples") },
          toolCalls: { full: total("before", "calls"), lean: total("after", "calls") },
          tokenChange,
          tokenChangeRange:
            perCase.length === 0
              ? undefined
              : { min: Math.min(...perCase), max: Math.max(...perCase) },
          validRate: { full: fullValid, lean: leanValid },
          validityChange,
          emptyReplyRateChange:
            fullEmpty === undefined || leanEmpty === undefined ? undefined : leanEmpty - fullEmpty,
          sameModelServer: full.modelServer === lean.modelServer,
          leanHolds,
          verdict:
            full.modelServer !== lean.modelServer
              ? "not comparable: different model servers"
              : tooFew
                ? "too few samples"
                : leanHolds
                  ? "yes"
                  : "no",
        },
      ];
    },
  );

const signedPercent = (value: number | undefined) =>
  value === undefined ? "-" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
const points = (value: number | undefined) =>
  value === undefined ? "-" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pts`;

/** What each replayed harness only approximates, for a person weighing its numbers. */
const APPROXIMATIONS: Readonly<Record<string, string>> = {
  pi: "Pi: Workshop's bridge declares three tools and defers the rest behind Pi's `tool_search`. The eval ranks a search with BM25 over each deferred tool's name and description, an approximation of Pi's own index, so the tools a search loads, and the prompt tokens of later requests, may differ from Pi's.",
  opencode:
    "OpenCode: Workshop's tools are reached through the Code Mode catalog and `search(...)`, whose ranking the eval approximates; `tools.opencode.*` calls return empty results except `models`, and long outputs are not truncated.",
};

export const reportMarkdown = (reports: ReadonlyArray<RunReport>) => {
  const comparison = profileComparison(reports);
  const notes = [...new Set(reports.map((report) => report.harness))]
    .toSorted()
    .flatMap((harness) => (APPROXIMATIONS[harness] ? [`- ${APPROXIMATIONS[harness]}`] : []));
  return [
    "# Tool profile report\n",
    ...reportTable(reports),
    ...(comparison.length === 0
      ? []
      : [
          "",
          "## Lean against full\n",
          `Over the cases both runs finished, each case weighted the same. Lean holds only when its first request has fewer prompt tokens and its share of valid tool calls is no lower. Fewer than ${MIN_SHARED_CASES} shared cases or ${MIN_TOOL_CALLS} tool calls on either side is too few to conclude.\n`,
          "| Harness | Model | Shared cases | Samples (full / lean) | Prompt tokens, first request | Per-case range | Valid tool calls (full / lean) | Empty replies per model call | Lean holds |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          ...comparison.map(
            (entry) =>
              `| ${entry.harness} | ${entry.model} | ${entry.sharedCases}${entry.unsharedCases > 0 ? ` (${entry.unsharedCases} left out)` : ""} | ${entry.samples.full} / ${entry.samples.lean} | ${signedPercent(entry.tokenChange)} | ${entry.tokenChangeRange === undefined ? "-" : `${signedPercent(entry.tokenChangeRange.min)} to ${signedPercent(entry.tokenChangeRange.max)}`} | ${percent(entry.validRate.full)} of ${entry.toolCalls.full} / ${percent(entry.validRate.lean)} of ${entry.toolCalls.lean} (${points(entry.validityChange)}) | ${points(entry.emptyReplyRateChange)} | ${entry.verdict} |`,
          ),
        ]),
    ...(notes.length === 0 ? [] : ["", "## Approximations\n", ...notes]),
    "",
  ].join("\n");
};

if (import.meta.main) {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" } },
  });
  if (positionals.length === 0) {
    process.stderr.write("Usage: pnpm mcp-tool-use:report <run dir>... [--out <dir>]\n");
    process.exit(1);
  }
  const reports = positionals.map(
    (dir) =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "report.json"), "utf8")) as RunReport,
  );
  const markdown = reportMarkdown(reports);
  if (values.out !== undefined) {
    NodeFS.mkdirSync(values.out, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(values.out, "report.json"),
      `${JSON.stringify({ runs: reports, comparison: profileComparison(reports) }, null, 2)}\n`,
    );
    NodeFS.writeFileSync(NodePath.join(values.out, "report.md"), markdown);
  }
  process.stdout.write(markdown);
}
