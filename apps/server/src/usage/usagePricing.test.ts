import { describe, expect, it } from "@effect/vitest";

import { cursorRateModel } from "@alstead/provider-cursor/server/accountUsage";
import type { UsageSpeed } from "@alstead/provider-core/server/usage";
import {
  cacheSavingsUsd,
  createOverrideRateTable,
  lookupRate,
  parseRateTable,
  priceLocalUsage,
  priceUsage,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("prices a local run only from a price the user set, as an estimate", () => {
    const table = parseRateTable({ "zai/glm-5": rate(1e-6) });
    const overrides = createOverrideRateTable({
      "glm-5-custom": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
    });
    const unpriced = {
      costUsd: 0,
      costSource: "unpriced",
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    };

    expect(priceUsage(table, record("glm-5")).costUsd).toBe(8);
    expect(priceLocalUsage(table, record("glm-5", 4), overrides, false)).toEqual({
      ...unpriced,
      estimatedCostUsd: 0,
    });
    expect(priceLocalUsage(table, record("glm-5-custom", 4), overrides, false)).toEqual({
      ...unpriced,
      estimatedCostUsd: 14,
    });
    expect(priceLocalUsage(table, record("glm-5"), overrides, true).estimatedCostUsd).toBe(8);
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
      });
    }
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(1.5);
  });

  it("prices Cursor cache savings at the base model rate", () => {
    const table = parseRateTable({
      "claude-fable-5-1": rate(10e-6, 1e-6),
      "xai/grok-4.7": rate(2e-6, 0.5e-6),
      "openrouter/x-ai/grok-4.7": rate(3e-6, 0.5e-6),
    });
    const cursorRecord = (model: string) => ({
      ...record(model, 0.25),
      rateModel: cursorRateModel(model),
    });

    expect(cacheSavingsUsd(table, cursorRecord("claude-fable-5-1-thinking-high"))).toBeCloseTo(9);
    expect(cacheSavingsUsd(table, cursorRecord("cursor-grok-4.7-high-fast"))).toBeCloseTo(1.5);
    expect(cacheSavingsUsd(table, cursorRecord("default"))).toBe(0);
    expect(priceUsage(table, cursorRecord("grok-4.7-xhigh-fast"))).toMatchObject({
      costUsd: 0.25,
      costSource: "providerReported",
    });
  });

  it("prices unknown models offline and uses input prices for omitted cache rates", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
    });

    expect(priceUsage(table, record("example-model"), overrides)).toMatchObject({
      costUsd: 14,
      costSource: "modelPriced",
    });
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(0);
  });

  it("preserves explicit zero rates and matches only the exact trimmed model ID", () => {
    const table = parseRateTable({});
    const overrides = createOverrideRateTable({
      " vendor/example-model[1m] ": {
        inputCostPerMillionTokens: 0,
        outputCostPerMillionTokens: 0,
      },
    });
    expect(priceUsage(table, record(" vendor/example-model[1m] ", 99), overrides)).toMatchObject({
      costUsd: 0,
      costSource: "modelPriced",
    });
    for (const model of [
      "example-model[1m]",
      "vendor/example-model",
      "vendor/Example-model[1m]",
      "other/example-model[1m]",
    ]) {
      expect(priceUsage(table, record(model), overrides).costSource).toBe("unpriced");
      expect(priceUsage(table, record(model, 99), overrides)).toEqual({
        costUsd: 99,
        costSource: "providerReported",
        categoryCostUsd: null,
        speedPremiumUsd: 0,
      });
    }
  });

  it("prices fast-mode requests at the model's published fast multiple", () => {
    const table = parseRateTable({
      "claude-opus-5-5": { ...rate(4e-6, 2e-7), provider_specific_entry: { fast: 2, us: 1.1 } },
      "claude-fable-5-1": { ...rate(1e-5, 2.5e-7), provider_specific_entry: { us: 1.1 } },
    });
    const overrides = createOverrideRateTable({
      "claude-opus-5-5": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 20 },
    });
    const cost = (model: string, speed: UsageSpeed, custom?: typeof overrides) =>
      priceUsage(table, record(model, null, speed), custom).costUsd;

    expect(cost("claude-opus-5-5", "fast")).toBeCloseTo(2 * cost("claude-opus-5-5", "standard"));
    expect(cacheSavingsUsd(table, record("claude-opus-5-5", null, "fast"))).toBeCloseTo(
      2 * cacheSavingsUsd(table, record("claude-opus-5-5")),
    );
    // No published fast tier, and custom prices, both stay at the standard rate.
    expect(cost("claude-fable-5-1", "fast")).toBe(cost("claude-fable-5-1", "standard"));
    expect(cost("claude-opus-5-5", "fast", overrides)).toBe(
      cost("claude-opus-5-5", "standard", overrides),
    );
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      speedPremiumUsd: expect.closeTo(29.4),
    });
    // A reported cost keeps its total and splits in proportion to list rates.
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      speedPremiumUsd: expect.closeTo(14.7),
    });
    // Without rates there is nothing to split it by.
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
        // No ultrafast cache rate: keeps the standard 10:1 input-to-cache ratio.
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(cacheSavingsUsd(table, record("gpt-6-astra", null, "ultrafast"))).toBeCloseTo(
      6 * cacheSavingsUsd(table, record("gpt-6-astra")),
    );
    // A tier the model does not publish bills at the standard rate.
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("keeps the canonical Fable rate separate from DeepInfra in either order", () => {
    const canonical = ["claude-fable-5", rate(1e-5, 1e-6)] as const;
    const deepInfra = ["deepinfra/anthropic/claude-fable-5", rate(1e-5)] as const;

    for (const entries of [
      [canonical, deepInfra],
      [deepInfra, canonical],
    ]) {
      const table = parseRateTable(Object.fromEntries(entries));

      expect(lookupRate(table, "claude-fable-5")?.cacheReadCostPerToken).toBe(1e-6);
      expect(lookupRate(table, "deepinfra/anthropic/claude-fable-5")?.cacheReadCostPerToken).toBe(
        1e-5,
      );
      expect(lookupRate(table, "other/claude-fable-5")).toBeNull();
    }
  });

  it("prices a bracketed context-tier variant at the base model's rate", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("leaves an ambiguous bare name unpriced", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(3),
    });

    expect(lookupRate(table, "provider-a/example-model")?.inputCostPerToken).toBe(1);
    expect(lookupRate(table, "provider-b/example-model")?.inputCostPerToken).toBe(3);
    expect(lookupRate(table, "example-model")).toBeNull();
  });
  describe("prefixed models with a rate key", () => {
    const table = parseRateTable({ llama3: rate(1e-6) });
    const prefixed = (model: string, rateModel: string) => ({
      ...record(model),
      rateModel,
    });
    const custom = (input: number) => ({
      inputCostPerMillionTokens: input,
      outputCostPerMillionTokens: input * 5,
    });

    it("keeps applying a price saved under the bare name", () => {
      const overrides = createOverrideRateTable({ llama3: custom(2) });

      // 2 + 2 (cache read at input) + 2 + 10 per million
      expect(priceUsage(table, prefixed("together/llama3", "llama3"), overrides).costUsd).toBe(16);
      expect(cacheSavingsUsd(table, prefixed("together/llama3", "llama3"), overrides)).toBe(0);
      expect(
        priceLocalUsage(table, prefixed("ollama/llama3", "llama3"), overrides, false)
          .estimatedCostUsd,
      ).toBe(16);
    });

    it("prefers the price saved under the prefixed name", () => {
      const overrides = createOverrideRateTable({
        llama3: custom(2),
        "together/llama3": custom(1),
      });

      expect(priceUsage(table, prefixed("together/llama3", "llama3"), overrides).costUsd).toBe(8);
      expect(
        priceLocalUsage(table, prefixed("together/llama3", "llama3"), overrides, false)
          .estimatedCostUsd,
      ).toBe(8);
    });

    it("leaves a record that has no rate key, or no matching name, as it was", () => {
      const overrides = createOverrideRateTable({ llama3: custom(2) });

      expect(priceUsage(table, record("together/llama3"), overrides).costSource).toBe("unpriced");
      expect(priceUsage(table, prefixed("together/llama3", "llama3")).costUsd).toBe(8);
      expect(priceUsage(table, prefixed("together/qwen3", "qwen3"), overrides).costSource).toBe(
        "unpriced",
      );
    });

    it("prices a Pi record by its prefixed override, then the list rate for its model", () => {
      const overrides = createOverrideRateTable({ "ollama/llama3": custom(3) });

      expect(priceUsage(table, prefixed("ollama/llama3", "llama3"), overrides).costUsd).toBe(24);
      expect(priceUsage(table, prefixed("openrouter/llama3", "llama3"), overrides).costUsd).toBe(8);
    });
  });

  it("rejects negative/non-finite rates and prevents NaN, Infinity, or negative USD costs", () => {
    const table = parseRateTable({
      "neg-rate": { input_cost_per_token: -1e-6, output_cost_per_token: 2e-6 },
      "nan-rate": { input_cost_per_token: Number.NaN, output_cost_per_token: 2e-6 },
      "good-model": rate(1e-6, 0.2e-6),
      "overflow-model": rate(1, 0.2),
    });
    expect(lookupRate(table, "neg-rate")).toBeNull();
    expect(lookupRate(table, "nan-rate")).toBeNull();

    const overrides = createOverrideRateTable({
      "neg-override": { inputCostPerMillionTokens: -1, outputCostPerMillionTokens: 2 },
      "nan-override": { inputCostPerMillionTokens: Number.NaN, outputCostPerMillionTokens: 2 },
      "bad-cache-override": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 5,
        cacheReadCostPerMillionTokens: -1,
        cacheWriteCostPerMillionTokens: Number.NaN,
      },
    });
    expect(lookupRate(overrides, "neg-override")).toBeNull();
    expect(lookupRate(overrides, "nan-override")).toBeNull();
    expect(lookupRate(overrides, "bad-cache-override")?.cacheReadCostPerToken).toBe(2 / 1_000_000);
    expect(lookupRate(overrides, "bad-cache-override")?.cacheCreationCostPerToken).toBe(
      2 / 1_000_000,
    );

    const poisonedTotals = {
      uncachedInputTokens: Number.NaN,
      cachedInputTokens: Number.POSITIVE_INFINITY,
      cacheCreationTokens: -500,
      outputTokens: 1e308,
      reasoningTokens: 0,
    };
    const pricedPoisoned = priceUsage(table, {
      model: "overflow-model",
      totals: poisonedTotals,
      reportedCostUsd: null,
      speed: "standard",
    });
    expect(Number.isFinite(pricedPoisoned.costUsd)).toBe(true);
    expect(pricedPoisoned.costUsd).toBeGreaterThanOrEqual(0);
    expect(pricedPoisoned.categoryCostUsd?.input).toBe(0);
    expect(pricedPoisoned.categoryCostUsd?.cacheRead).toBe(0);
    expect(pricedPoisoned.categoryCostUsd?.cacheWrite).toBe(0);
    expect(pricedPoisoned.categoryCostUsd?.output).toBe(0);

    const savings = cacheSavingsUsd(table, {
      model: "overflow-model",
      totals: poisonedTotals,
      reportedCostUsd: null,
      speed: "standard",
    });
    expect(Number.isFinite(savings)).toBe(true);
    expect(savings).toBe(0);

    // Negative reportedCostUsd is ignored for both known and unknown models.
    expect(priceUsage(table, record("good-model", -5)).costSource).toBe("modelPriced");
    expect(priceUsage(table, record("good-model", -5)).costUsd).toBeGreaterThan(0);
    expect(priceUsage(table, record("unknown-model", -3))).toEqual({
      costUsd: 0,
      costSource: "unpriced",
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });
});
