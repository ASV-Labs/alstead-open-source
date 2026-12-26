/**
 * Model rate lookup and cost arithmetic.
 *
 * Rates come from LiteLLM's `model_prices_and_context_window.json`, the same
 * table `ccusage` prices against. Everything here is pure: fetching and caching
 * the table lives in `UsageService`.
 *
 * @module usagePricing
 */
import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@alstead/contracts";

import type { UsageRecord, UsageSpeed } from "@alstead/provider-core/server/usage";

/** Token rates for one billing speed. All values are USD per token. */
export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
}

/**
 * The subset of a LiteLLM entry we price against: standard rates, plus rates
 * for each faster speed the model publishes. A request at a speed with no
 * published rates bills at the standard rates.
 *
 * LiteLLM also publishes `*_above_272k_tokens`, `*_flex`, and `*_batches`
 * variants. Transcripts don't record those, so we don't price them.
 */
export interface ModelRate extends TokenRates {
  /**
   * From LiteLLM's `provider_specific_entry.fast` multiple (Claude fast mode),
   * or else its `*_priority` rates (Codex `priority`).
   */
  readonly fast: TokenRates | null;
  /** From LiteLLM's `*_ultrafast` rates (Codex `ultrafast`). */
  readonly ultrafast: TokenRates | null;
}

export type RateTable = ReadonlyMap<string, ModelRate>;

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sanitizeTokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteNonNegativeOrZero(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Custom IDs keep their case, provider prefix, and variant suffix. Custom rates
 * apply as entered, at every speed.
 */
export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  const table = new Map<string, ModelRate>();
  for (const [model, prices] of Object.entries(overrides)) {
    const inputPerMillion = nonNegativeFinite(prices.inputCostPerMillionTokens);
    const outputPerMillion = nonNegativeFinite(prices.outputCostPerMillionTokens);
    if (inputPerMillion === null || outputPerMillion === null) continue;
    const cacheReadPerMillion =
      nonNegativeFinite(prices.cacheReadCostPerMillionTokens) ?? inputPerMillion;
    const cacheWritePerMillion =
      nonNegativeFinite(prices.cacheWriteCostPerMillionTokens) ?? inputPerMillion;
    const inputCostPerToken = inputPerMillion / 1_000_000;
    const outputCostPerToken = outputPerMillion / 1_000_000;
    const cacheReadCostPerToken = cacheReadPerMillion / 1_000_000;
    const cacheCreationCostPerToken = cacheWritePerMillion / 1_000_000;
    if (
      !Number.isFinite(inputCostPerToken) ||
      !Number.isFinite(outputCostPerToken) ||
      !Number.isFinite(cacheReadCostPerToken) ||
      !Number.isFinite(cacheCreationCostPerToken)
    ) {
      continue;
    }
    table.set(model.trim(), {
      inputCostPerToken,
      outputCostPerToken,
      cacheReadCostPerToken,
      cacheCreationCostPerToken,
      fast: null,
      ultrafast: null,
    });
  }
  return table;
}

/** One raw LiteLLM entry. Field names carry a tier suffix, e.g. `_priority`. */
type LiteLlmEntry = Readonly<Record<string, unknown>>;

/**
 * Reads one rate set, `suffix` selecting a tier such as `_priority`. Returns
 * `null` without both an input and an output rate.
 *
 * Anthropic bills cache reads at a discount and cache writes at a premium.
 * When the standard tier omits them, cached input is priced as plain input
 * rather than as free. A faster tier that omits them keeps the standard tier's
 * cache-to-input ratio.
 */
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
): TokenRates | null {
  const input = nonNegativeFinite(entry[`input_cost_per_token${suffix}`]);
  const output = nonNegativeFinite(entry[`output_cost_per_token${suffix}`]);
  if (input === null || output === null) return null;
  const cacheRate = (name: string, field: "cacheReadCostPerToken" | "cacheCreationCostPerToken") =>
    nonNegativeFinite(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? finiteNonNegativeOrZero((standard[field] / standard.inputCostPerToken) * input)
      : input);
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken: cacheRate(
      "cache_creation_input_token_cost",
      "cacheCreationCostPerToken",
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates | null {
  const scaled = {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
  };
  return Number.isFinite(scaled.inputCostPerToken) &&
    Number.isFinite(scaled.outputCostPerToken) &&
    Number.isFinite(scaled.cacheReadCostPerToken) &&
    Number.isFinite(scaled.cacheCreationCostPerToken)
    ? scaled
    : null;
}

/** Reads `provider_specific_entry.fast`, e.g. `2` for Claude Opus 5.5. */
function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = nonNegativeFinite((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

/**
 * Projects the LiteLLM document into a rate table.
 *
 * Entries without both an input and an output rate are dropped: a half-priced
 * model would silently under-report cost, which is worse than reporting the
 * model as unpriced.
 *
 * Entries keep their full normalized key; a bare name is aliased only when no
 * canonical entry exists and every qualified entry has the same rate.
 */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    const multiple = fastMultiplier(entry);
    table.set(key, {
      ...standard,
      fast:
        multiple === null
          ? readTokenRates(entry, "_priority", standard)
          : scaleTokenRates(standard, multiple),
      ultrafast: readTokenRates(entry, "_ultrafast", standard),
    });
  }

  // `null` marks a bare name claimed at conflicting rates: no alias for it.
  const aliasCandidates = new Map<string, ModelRate | null>();
  for (const [key, rate] of table) {
    const alias = bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const held = aliasCandidates.get(alias);
    if (held === undefined) {
      aliasCandidates.set(alias, rate);
    } else if (held !== null && !sameRate(held, rate)) {
      aliasCandidates.set(alias, null);
    }
  }
  for (const [alias, rate] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken
  );
}

function sameRate(a: ModelRate, b: ModelRate): boolean {
  return (
    sameTokenRates(a, b) &&
    sameTokenRates(a.fast, b.fast) &&
    sameTokenRates(a.ultrafast, b.ultrafast)
  );
}

/** The rates a request at `speed` bills at. */
function ratesAt(rate: ModelRate, speed: UsageSpeed): TokenRates {
  return (speed === "standard" ? null : rate[speed]) ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/**
 * Drops a bracketed variant suffix such as `claude-fable-5-1[1m]`, which
 * Claude Code writes for the 1M context tier. The rate table only knows the
 * base name, and we price at the base tier anyway.
 */
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

/**
 * Models we never price, regardless of the table.
 *
 * `<synthetic>` marks locally generated messages that were never billed. Bare
 * family names ("opus", "sonnet") are genuinely ambiguous across generations,
 * so we report them as unpriced instead of guessing a generation.
 */
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/**
 * Lookups per table, by raw model name. A scan prices every record twice
 * against a few dozen models, and tables are never mutated once built.
 */
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(table);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(table, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model);
    resolved.set(model, rate);
  }
  return rate;
}

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? null;
}

/** The parts of a transcript record that decide its price. */
export type PricedRecord = Pick<
  UsageRecord,
  "model" | "rateModel" | "totals" | "speed" | "reportedCostUsd"
>;

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  /** `costUsd` by token category, or `null` when no rates are known to split it. */
  readonly categoryCostUsd: UsageCategoryCost | null;
  /** What `costUsd` exceeds the same tokens at standard rates. `0` without rates. */
  readonly speedPremiumUsd: number;
  /** A local run's equivalent API spend from a price the user set; never part of `costUsd`. */
  readonly estimatedCostUsd?: number;
}

function costByCategory(totals: UsageTokenTotals, rates: TokenRates): UsageCategoryCost {
  return {
    input: finiteNonNegativeOrZero(
      sanitizeTokenCount(totals.uncachedInputTokens) * rates.inputCostPerToken,
    ),
    cacheRead: finiteNonNegativeOrZero(
      sanitizeTokenCount(totals.cachedInputTokens) * rates.cacheReadCostPerToken,
    ),
    cacheWrite: finiteNonNegativeOrZero(
      sanitizeTokenCount(totals.cacheCreationTokens) * rates.cacheCreationCostPerToken,
    ),
    output: finiteNonNegativeOrZero(
      sanitizeTokenCount(totals.outputTokens) * rates.outputCostPerToken,
    ),
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return finiteNonNegativeOrZero(cost.input + cost.cacheRead + cost.cacheWrite + cost.output);
}

/**
 * The user's entry for a record: under its own model name first, then under
 * its `rateModel`, so a name saved before a provider began prefixing models
 * (OpenCode's `llama3`, now `ollama/llama3`) keeps applying.
 */
export function overrideKey<T>(
  entries: ReadonlyMap<string, T> | undefined,
  record: Pick<UsageRecord, "model" | "rateModel">,
): string | undefined {
  if (entries === undefined) return undefined;
  const model = record.model.trim();
  if (entries.has(model)) return model;
  const rateModel = record.rateModel?.trim();
  return rateModel !== undefined && entries.has(rateModel) ? rateModel : undefined;
}

/**
 * Prices one record's tokens.
 *
 * A provider-reported cost is kept as is, and split by category and speed in
 * proportion to the model's list rates when those are known.
 *
 * `reasoningTokens` is intentionally not charged separately: it is already
 * counted inside `outputTokens`.
 */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { model, totals, reportedCostUsd } = record;
  const overrideName = overrideKey(overrides, record);
  const override = overrideName === undefined ? undefined : overrides?.get(overrideName);
  const reported =
    override === undefined &&
    reportedCostUsd !== null &&
    Number.isFinite(reportedCostUsd) &&
    reportedCostUsd >= 0
      ? reportedCostUsd
      : null;
  const unsplit = (costUsd: number, costSource: UsageCostSource): PricedUsage => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
  });
  const rate = override ?? lookupRate(table, record.rateModel ?? model);
  if (rate === null) {
    return reported === null ? unsplit(0, "unpriced") : unsplit(reported, "providerReported");
  }

  const listCost = costByCategory(totals, ratesAt(rate, record.speed));
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported");
  const premiumUsd =
    record.speed === "standard" ? 0 : listCostUsd - sumCategories(costByCategory(totals, rate));
  const rawScale = reported === null ? 1 : reported / listCostUsd;
  const scale = Number.isFinite(rawScale) && rawScale >= 0 ? rawScale : 0;
  const scaledPremium = premiumUsd * scale;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: finiteNonNegativeOrZero(listCost.input * scale),
      cacheRead: finiteNonNegativeOrZero(listCost.cacheRead * scale),
      cacheWrite: finiteNonNegativeOrZero(listCost.cacheWrite * scale),
      output: finiteNonNegativeOrZero(listCost.output * scale),
    },
    speedPremiumUsd: Number.isFinite(scaledPremium) ? scaledPremium : 0,
  };
}

/**
 * A local run is never cloud spend, whatever cloud model shares its name. Only
 * a price the user set, or a mapping to another model, gives it a cost, kept
 * apart as estimated API spend.
 */
export function priceLocalUsage(
  table: RateTable,
  record: PricedRecord,
  overrides: RateTable | undefined,
  mapped: boolean,
): PricedUsage {
  const priced =
    mapped || overrideKey(overrides, record) !== undefined
      ? priceUsage(table, { ...record, reportedCostUsd: null }, overrides)
      : null;
  return {
    costUsd: 0,
    costSource: "unpriced",
    categoryCostUsd: null,
    speedPremiumUsd: 0,
    estimatedCostUsd: priced?.costUsd ?? 0,
  };
}

/**
 * What the cached input would have cost at full input rates, minus what it
 * actually cost. Drives the "cache savings" figure.
 */
export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): number {
  const overrideName = overrideKey(overrides, record);
  const rate =
    (overrideName === undefined ? undefined : overrides?.get(overrideName)) ??
    lookupRate(table, record.rateModel ?? record.model);
  if (rate === null) return 0;
  const rates = ratesAt(rate, record.speed);
  const diff = rates.inputCostPerToken - rates.cacheReadCostPerToken;
  if (diff <= 0) return 0;
  return finiteNonNegativeOrZero(sanitizeTokenCount(record.totals.cachedInputTokens) * diff);
}
