import { describe, expect, it } from "@effect/vitest";

import { resolveModelAliases, UsageAggregator } from "./usageAggregation.ts";
import { ProviderDriverKind } from "@t3tools/contracts";
import { collectLocalUsageModels } from "@t3tools/shared/usageMerge";

import { createOverrideRateTable, type RateTable } from "./usagePricing.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      fast: {
        inputCostPerToken: 2e-5,
        outputCostPerToken: 1e-4,
        cacheReadCostPerToken: 2e-6,
        cacheCreationCostPerToken: 2.5e-5,
      },
      ultrafast: null,
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    // 2026-08-07T04:05Z is still Aug 6 in Los Angeles.
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(
  records: readonly UsageRecord[],
  timeZone = "UTC",
  resolution: "day" | "hour" = "day",
) {
  const hourlyBounds =
    resolution === "hour"
      ? {
          sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
          untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        }
      : {};
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    resolution,
    ...hourlyBounds,
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("requires exact bounds for hourly aggregation", () => {
    expect(
      () =>
        new UsageAggregator({
          timeZone: "UTC",
          sinceDay: "2026-08-01",
          untilDay: "2026-08-31",
          resolution: "hour",
          rates,
        }),
    ).toThrow("requires exact time bounds");
  });

  it("splits a bucket's cost by category and speed", () => {
    const [bucket] = aggregate([record(), record({ speed: "fast" })]).buckets;

    // Standard costs $0.005625 and fast twice that.
    expect(bucket).toMatchObject({
      costUsd: expect.closeTo(0.016875),
      categoryCostUsd: {
        input: expect.closeTo(0.003),
        cacheRead: expect.closeTo(0.003),
        cacheWrite: expect.closeTo(0.000375),
        output: expect.closeTo(0.0075),
      },
      fastCostUsd: expect.closeTo(0.01125),
      speedPremiumUsd: expect.closeTo(0.005625),
    });
    expect(bucket).not.toHaveProperty("ultrafastCostUsd");
  });

  it("keeps only the first record for a repeated dedupe key", () => {
    const result = aggregate([
      record({ dedupeKey: "msg_1:" }),
      record({ dedupeKey: "msg_1:" }),
      record({ dedupeKey: "msg_1:" }),
    ]);

    expect(result.duplicatesDropped).toBe(2);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.records).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("still sums records that carry no dedupe key", () => {
    const result = aggregate([record(), record()]);

    expect(result.duplicatesDropped).toBe(0);
    expect(result.buckets[0]?.totals.outputTokens).toBe(100);
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("finds the day at a quarter-hour zone's midnight across interleaved buckets", () => {
    // Kathmandu is UTC+5:45, so its midnight falls at 18:15 UTC.
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T18:14:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-01T18:15:00.000Z"), model: "claude-opus-5" }),
        record({ timestampMs: Date.parse("2026-08-01T18:16:00.000Z") }),
      ],
      "Asia/Kathmandu",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.model, bucket.records])).toEqual([
      ["2026-08-01", "claude-fable-5", 1],
      ["2026-08-02", "claude-fable-5", 2],
      ["2026-08-02", "claude-opus-5", 1],
    ]);
  });

  it("finds the day at a fixed offset's midnight between quarter hours", () => {
    // At +00:01, midnight falls at 23:59 UTC.
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-01T23:58:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-01T23:59:00.000Z") }),
      ],
      "+00:01",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.records])).toEqual([
      ["2026-08-01", 1],
      ["2026-08-02", 1],
    ]);
  });

  it("splits an hourly request into fixed buckets anchored to its exact start", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-07T02:40:13.944Z") }),
        record({ timestampMs: Date.parse("2026-08-07T03:40:13.944Z") }),
      ],
      "America/Los_Angeles",
      "hour",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.hourStart])).toEqual([
      ["2026-08-06", "2026-08-07T02:37:00.000Z"],
      ["2026-08-06", "2026-08-07T03:37:00.000Z"],
    ]);
  });

  it("uses an inclusive start and exclusive end for rolling windows", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-06T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-06T04:37:00.000Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:36:59.999Z") }),
        record({ timestampMs: Date.parse("2026-08-07T04:37:00.000Z") }),
      ],
      "UTC",
      "hour",
    );

    expect(result.outOfWindow).toBe(2);
    expect(result.buckets.map((bucket) => bucket.hourStart)).toEqual([
      "2026-08-06T04:37:00.000Z",
      "2026-08-07T03:37:00.000Z",
    ]);
  });

  it("keeps daily payloads collapsed when hourly resolution is not requested", () => {
    const result = aggregate([
      record({ timestampMs: Date.parse("2026-08-07T04:05:13.944Z") }),
      record({ timestampMs: Date.parse("2026-08-07T05:05:13.944Z") }),
    ]);

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.hourStart).toBeUndefined();
    expect(result.buckets[0]?.records).toBe(2);
  });

  it("prices against the rate table", () => {
    const result = aggregate([record()]);

    // 100*1e-5 + 1000*1e-6 + 10*1.25e-5 + 50*5e-5
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.004625, 9);
    expect(result.buckets[0]?.costSource).toBe("modelPriced");
  });

  it("counts tokens but not cost for a model with no rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("prefers a reported cost over the rate table", () => {
    const result = aggregate([record({ reportedCostUsd: 1.25 })]);

    expect(result.buckets[0]?.costUsd).toBe(1.25);
    expect(result.buckets[0]?.costSource).toBe("providerReported");
  });

  it("drops records outside the window", () => {
    const result = aggregate([record({ timestampMs: Date.parse("2026-07-01T12:00:00Z") })]);

    expect(result.outOfWindow).toBe(1);
    expect(result.buckets).toHaveLength(0);
  });

  it("reports whether a record contributed", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
    });

    expect(aggregator.add(record({ dedupeKey: "msg_1:" }))).toBe(true);
    expect(aggregator.add(record({ dedupeKey: "msg_1:" }))).toBe(false);
    expect(aggregator.add(record({ timestampMs: Date.parse("2026-07-01T12:00:00Z") }))).toBe(false);
  });

  it("folds a mapped model into its target and prices it there", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ "example-preview": "claude-fable-5" }),
    });
    aggregator.add(record());
    aggregator.add(record({ model: "example-preview", rateModel: "example-preview-high" }));
    const result = aggregator.finish();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.model).toBe("claude-fable-5");
    expect(result.buckets[0]?.records).toBe(2);
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.00925, 9);
    expect(result.buckets[0]?.unpricedRecords).toBe(0);
  });

  it("keeps applying a mapping saved under the bare name to a prefixed record", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({
        "example-preview": "claude-fable-5",
        "pi/example-preview": "claude-fable-5-prefixed",
      }),
    });
    aggregator.add(record({ model: "together/example-preview", rateModel: "example-preview" }));
    aggregator.add(record({ model: "pi/example-preview", rateModel: "example-preview" }));
    aggregator.add(record({ model: "together/example-preview" }));
    const models = aggregator
      .finish()
      .buckets.map((bucket) => [bucket.model, bucket.records])
      .sort();

    expect(models).toEqual([
      ["claude-fable-5", 1],
      ["claude-fable-5-prefixed", 1],
      ["together/example-preview", 1],
    ]);
  });

  it("separates providers and models into their own buckets", () => {
    const result = aggregate([
      record(),
      record({ provider: "codex", model: "gpt-5.6-sol" }),
      record({ model: "claude-opus-5" }),
    ]);

    expect(result.buckets).toHaveLength(3);
  });
  const localModel = (slug: string) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  });
  const localModels = collectLocalUsageModels([
    {
      driver: ProviderDriverKind.make("pi"),
      inference: "local",
      models: [
        localModel("claude-fable-5"),
        localModel("ollama/local-coder"),
        localModel("default"),
      ],
    },
  ]);
  const aggregateLocal = (records: readonly UsageRecord[]) => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      priceOverrides: createOverrideRateTable({
        "ollama/local-coder": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 },
      }),
      localModels,
    });
    for (const entry of records) aggregator.add(entry);
    return aggregator.finish().buckets;
  };

  it("keeps local runs out of cost, with a price the user set as an estimate", () => {
    const [named, priced] = aggregateLocal([
      record({ provider: "pi", reportedCostUsd: 1.25 }),
      record({ provider: "pi", model: "ollama/local-coder" }),
    ]);

    expect(named).toMatchObject({ model: "claude-fable-5", costUsd: 0, cacheSavingsUsd: 0 });
    expect(named).not.toHaveProperty("estimatedCostUsd");
    expect(named?.unpricedRecords).toBe(1);
    expect(priced).toMatchObject({ costUsd: 0, estimatedCostUsd: 0.00116 });
  });

  it("keeps the price of a cloud run of a model that shares a local model's name", () => {
    const priced = record({ reportedCostUsd: null });
    const [cloud] = aggregateLocal([priced]);
    const [unscoped] = aggregateLocal([record({ provider: "pi", model: "local-coder" })]);
    const [harnessDefault] = aggregateLocal([
      record({ provider: "pi", model: "default", reportedCostUsd: 0.5 }),
    ]);

    // A Claude Code run of claude-fable-5 is cloud spend even though Pi serves a local one.
    expect(cloud).toMatchObject({ provider: "claude", model: "claude-fable-5" });
    expect(cloud?.costUsd).toBeGreaterThan(0);
    // A local slug's last path segment does not stand for it.
    expect(unscoped).not.toHaveProperty("estimatedCostUsd");
    expect(unscoped?.unpricedRecords).toBe(1);
    // "default" names the harness's choice, so its reported cost stands.
    expect(harnessDefault?.costUsd).toBe(0.5);
  });
});

describe("OpenCode usage of local models", () => {
  const modelOf = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });
  const localModels = collectLocalUsageModels([
    {
      driver: ProviderDriverKind.make("opencode"),
      inference: "local",
      models: [modelOf("ollama/llama3"), modelOf("default")],
    },
  ]);
  const llama3Rates: RateTable = new Map([
    [
      "llama3",
      {
        inputCostPerToken: 1e-5,
        outputCostPerToken: 5e-5,
        cacheReadCostPerToken: 1e-6,
        cacheCreationCostPerToken: 1.25e-5,
        fast: null,
        ultrafast: null,
      },
    ],
  ]);

  // The OpenCode reader records `provider/model` as the model and the bare id as its rate key.
  const opencode = (providerId: string) =>
    record({ provider: "opencode", model: `${providerId}/llama3`, rateModel: "llama3" });

  it("shows a local OpenCode run as Local and unpriced, and keeps a cloud run's price", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates: llama3Rates,
      localModels,
    });
    aggregator.add(opencode("ollama"));
    aggregator.add(opencode("together"));
    const buckets = aggregator.finish().buckets;
    const local = buckets.find((bucket) => bucket.model === "ollama/llama3");
    const cloud = buckets.find((bucket) => bucket.model === "together/llama3");

    expect(local).toMatchObject({ provider: "opencode", costUsd: 0, unpricedRecords: 1 });
    expect(local).not.toHaveProperty("estimatedCostUsd");
    // 100*1e-5 + 1000*1e-6 + 10*1.25e-5 + 50*5e-5
    expect(cloud?.costUsd).toBeCloseTo(0.004625, 9);
    expect(cloud?.unpricedRecords).toBe(0);
  });

  // Pi and OpenCode reach a linked model server as `t3-<server>`. While that server is down,
  // unlinked or removed, no instance lists the model, so the run is not in `localModels`.
  it("never prices a model server run from a cloud price, whether or not anything lists it", () => {
    const aggregate = (priceOverrides?: RateTable) => {
      const aggregator = new UsageAggregator({
        timeZone: "UTC",
        sinceDay: "2026-08-01",
        untilDay: "2026-08-31",
        rates: llama3Rates,
        localModels: new Set(),
        ...(priceOverrides === undefined ? {} : { priceOverrides }),
      });
      aggregator.add(opencode("t3-rtx"));
      aggregator.add(
        record({ provider: "pi", model: "t3-rtx/llama3", rateModel: "llama3", reportedCostUsd: 2 }),
      );
      aggregator.add(opencode("together"));
      // Codex records the bare model, so a Codex model named like a gateway slug is not one.
      aggregator.add(record({ provider: "codex", model: "t3-rtx/llama3", rateModel: "llama3" }));
      return aggregator.finish().buckets;
    };
    const buckets = aggregate();
    const find = (provider: string, model: string) =>
      buckets.find((bucket) => bucket.provider === provider && bucket.model === model);

    for (const provider of ["opencode", "pi"]) {
      const run = find(provider, "t3-rtx/llama3");
      expect(run).toMatchObject({ costUsd: 0, unpricedRecords: 1, cacheSavingsUsd: 0 });
      expect(run).not.toHaveProperty("estimatedCostUsd");
    }
    expect(find("opencode", "together/llama3")?.costUsd).toBeCloseTo(0.004625, 9);
    expect(find("codex", "t3-rtx/llama3")?.costUsd).toBeCloseTo(0.004625, 9);

    // A price the user set still gives an estimate, outside the cost total.
    const estimated = aggregate(
      createOverrideRateTable({
        "t3-rtx/llama3": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 1 },
      }),
    ).find((bucket) => bucket.provider === "opencode" && bucket.model === "t3-rtx/llama3");
    expect(estimated?.costUsd).toBe(0);
    expect(estimated?.estimatedCostUsd).toBeGreaterThan(0);
  });
});

describe("resolveModelAliases", () => {
  it("follows chains to the final model and drops chains that enter a loop", () => {
    expect(
      resolveModelAliases({
        "preview[1m]": "preview",
        preview: "example-model",
        loop: "back",
        back: "loop",
        intoLoop: "loop",
        self: "self",
      }),
    ).toEqual(
      new Map([
        ["preview[1m]", "example-model"],
        ["preview", "example-model"],
      ]),
    );
  });
});
