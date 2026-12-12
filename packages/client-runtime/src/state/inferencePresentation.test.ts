import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type InferenceUsageRow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  cachedPromptShare,
  formatLastRequestCached,
  formatLastRequestCompact,
  formatLastRequestServer,
  formatLastRequestTiming,
  formatLocalComputeDistribution,
  formatMeasuredSeconds,
  formatTokensPerSecond,
  groupLocalCompute,
  lastRequestObservations,
  localComputeCachedShare,
  sumLocalCompute,
} from "./inferencePresentation.ts";

const unmeasured = {
  serverId: InferenceServerId.make("rtx"),
  model: "glm",
  completedAt: "2026-11-07T00:00:00.000Z",
  promptTokens: null,
  cachedPromptTokens: null,
  completionTokens: null,
  queueWaitMs: null,
  ttftMs: null,
  decodeTokensPerSecond: null,
};

const measured = {
  ...unmeasured,
  serverId: InferenceServerId.make("spark1"),
  promptTokens: 12_345,
  cachedPromptTokens: 9_876,
  completionTokens: 200,
  queueWaitMs: 420,
  ttftMs: 1_234,
  decodeTokensPerSecond: 35.4,
};

describe("last request", () => {
  it("shows a dash for anything the gateway did not measure", () => {
    expect(formatLastRequestCompact(unmeasured)).toBe("– prompt · TTFT –");
    expect(formatLastRequestTiming(unmeasured)).toBe("– · waited –");
    expect(formatLastRequestCached(unmeasured)).toBeNull();
  });

  it("formats measured values", () => {
    expect(formatLastRequestCompact(measured)).toBe("12.3K prompt · cached 80% · TTFT 1.2 s");
    expect(formatLastRequestTiming(measured)).toBe("35 tok/s · waited 0.4 s");
  });

  it("has no cached share for an empty or unknown prompt", () => {
    expect(cachedPromptShare(0, 0)).toBeNull();
    expect(cachedPromptShare(100, null)).toBeNull();
    expect(cachedPromptShare(100, 120)).toBe(1);
  });

  it("names the fallback and notes only observed changes", () => {
    const name = (id: string) => (id === "rtx" ? "RTX box" : id);
    expect(formatLastRequestServer(measured, name)).toBe("Served by spark1");
    expect(
      formatLastRequestServer({ ...measured, fallbackFrom: InferenceServerId.make("rtx") }, name),
    ).toBe("Served by spark1 (fallback from RTX box)");
    expect(lastRequestObservations(measured)).toEqual([]);
    expect(
      lastRequestObservations({ ...measured, staticPrefixChanged: false, serverChanged: false }),
    ).toEqual([]);
    expect(
      lastRequestObservations({ ...measured, staticPrefixChanged: true, serverChanged: true }),
    ).toEqual([
      "Instructions or tools changed since the previous request",
      "Different model server than the previous request",
    ]);
    expect(lastRequestObservations({ ...measured, stopReason: "loop" })).toEqual([
      "Stopped by Alstead Workshop: the reply kept repeating the same text",
    ]);
  });
});

const none = { n: 0, p50: null, p95: null };

function row(
  serverId: string,
  model: string,
  purpose: InferenceUsageRow["purpose"],
  requests: number,
  promptTokensWithCacheData?: number,
): InferenceUsageRow {
  return {
    serverId: InferenceServerId.make(serverId),
    model,
    purpose,
    requests,
    failed: 1,
    promptTokens: requests * 100,
    cachedPromptTokens: requests * 50,
    ...(promptTokensWithCacheData === undefined ? {} : { promptTokensWithCacheData }),
    completionTokens: requests * 10,
    queueWaitMs: none,
    ttftMs: none,
    decodeTokensPerSecond: none,
  };
}

const rtx = {
  id: InferenceServerId.make("rtx"),
  displayName: "RTX box",
} as InferenceServerSnapshot;

describe("local compute", () => {
  it("groups purposes under their server and model, busiest first, keeping removed servers", () => {
    const groups = groupLocalCompute(
      [
        row("rtx", "glm", "background", 2, 200),
        row("gone", "qwen", "interactive", 9),
        row("rtx", "glm", "interactive", 4, 250),
        row("rtx", "glm", "scheduled", 1),
      ],
      [rtx],
    );
    expect(groups.map((group) => [group.serverName, group.model])).toEqual([
      ["gone", "qwen"],
      ["RTX box", "glm"],
    ]);
    expect(groups[1]!.rows.map((entry) => entry.purpose)).toEqual([
      "interactive",
      "scheduled",
      "background",
    ]);
    expect(groups[1]!.totals).toEqual({
      requests: 7,
      failed: 3,
      promptTokens: 700,
      cachedPromptTokens: 350,
      promptTokensWithCacheData: 450,
      completionTokens: 70,
    });
  });

  it("sums nothing to zero", () => {
    expect(groupLocalCompute([], null)).toEqual([]);
    expect(sumLocalCompute([]).requests).toBe(0);
  });

  it("shares cached tokens only over requests that reported cache use", () => {
    expect(localComputeCachedShare(sumLocalCompute([row("rtx", "glm", "interactive", 2)]))).toBe(
      null,
    );
    expect(
      localComputeCachedShare({ cachedPromptTokens: 150, promptTokensWithCacheData: 300 }),
    ).toBe(0.5);
    expect(localComputeCachedShare({ cachedPromptTokens: 0, promptTokensWithCacheData: 0 })).toBe(
      null,
    );
  });

  it("shows median and p95, or a dash when nothing was measured", () => {
    expect(formatLocalComputeDistribution({ n: 3, p50: 420, p95: 12_600 }, "seconds")).toBe(
      "0.4 s / 13 s",
    );
    expect(formatLocalComputeDistribution({ n: 3, p50: 35.4, p95: 50 }, "rate")).toBe("35 tok/s");
    expect(formatLocalComputeDistribution(none, "seconds")).toBe("–");
    expect(formatMeasuredSeconds(null)).toBe("–");
    expect(formatMeasuredSeconds(46)).toBe("0.05 s");
    expect(formatTokensPerSecond(7.26)).toBe("7.3 tok/s");
  });
});
