import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type CompareSessionState,
  type CompareTarget,
} from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canStartCompare,
  compareTargetKey,
  formatCompareCostBadge,
  formatCompareLatencyBadge,
  formatCompareTokPerSecBadge,
  hasCompareStreamingResponses,
  isCompareTargetSelected,
  toggleCompareTarget,
} from "./compareModels.ts";

const claudeTarget: CompareTarget = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
  displayName: "Claude Sonnet 4.6",
};

const ollamaTarget: CompareTarget = {
  instanceId: ProviderInstanceId.make("ollama"),
  model: "qwen3-coder:30b",
  displayName: "Qwen3 Coder 30B",
};

const codexTarget: CompareTarget = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const geminiTarget: CompareTarget = {
  instanceId: ProviderInstanceId.make("gemini"),
  model: "gemini-2.5-pro",
};

const fifthTarget: CompareTarget = {
  instanceId: ProviderInstanceId.make("grok"),
  model: "grok-3",
};

describe("compareModels state helpers", () => {
  it("toggles targets and enforces the 2..4 range", () => {
    let targets: ReadonlyArray<CompareTarget> = [];
    expect(canStartCompare(targets)).toBe(false);

    targets = toggleCompareTarget(targets, claudeTarget);
    expect(targets).toHaveLength(1);
    expect(canStartCompare(targets)).toBe(false);

    targets = toggleCompareTarget(targets, ollamaTarget);
    expect(targets).toHaveLength(2);
    expect(canStartCompare(targets)).toBe(true);
    expect(isCompareTargetSelected(targets, ollamaTarget.instanceId, ollamaTarget.model)).toBe(
      true,
    );

    targets = toggleCompareTarget(targets, codexTarget);
    targets = toggleCompareTarget(targets, geminiTarget);
    expect(targets).toHaveLength(4);

    // 5th target ignored due to MAX_COMPARE_TARGETS = 4
    targets = toggleCompareTarget(targets, fifthTarget);
    expect(targets).toHaveLength(4);

    // Removing an existing target works
    targets = toggleCompareTarget(targets, codexTarget);
    expect(targets).toHaveLength(3);
    expect(compareTargetKey(claudeTarget)).toBe("claudeAgent::claude-sonnet-4-6");
  });

  it("formats latency, tok/s, and cost badges", () => {
    expect(formatCompareLatencyBadge(420)).toBe("420 ms");
    expect(formatCompareLatencyBadge(1460)).toBe("1.5s");
    expect(formatCompareLatencyBadge(undefined)).toBeNull();

    expect(formatCompareTokPerSecBadge(64.52)).toBe("64.5 tok/s");
    expect(formatCompareTokPerSecBadge(0)).toBeNull();

    expect(formatCompareCostBadge(0)).toBe("$0.00");
    expect(formatCompareCostBadge(0.0025)).toBe("$0.0025");
    expect(formatCompareCostBadge(0.184)).toBe("$0.18");
  });

  it("detects streaming responses in CompareSessionState", () => {
    const session: CompareSessionState = {
      compareId: "cmp-1",
      projectId: ProjectId.make("p1"),
      targets: [claudeTarget, ollamaTarget],
      rounds: [
        {
          roundId: "r1",
          prompt: "Hi",
          createdAt: "2026-12-30T10:00:00.000Z",
          responses: [
            {
              targetKey: "claudeAgent::claude-sonnet-4-6",
              target: claudeTarget,
              threadId: ThreadId.make("t1"),
              status: "completed",
              content: "Done",
            },
            {
              targetKey: "ollama::qwen3-coder:30b",
              target: ollamaTarget,
              threadId: ThreadId.make("t2"),
              status: "streaming",
              content: "Working...",
            },
          ],
        },
      ],
      winnerTargetKey: null,
      collapsedThreadId: null,
    };

    expect(hasCompareStreamingResponses(session)).toBe(true);
    expect(hasCompareStreamingResponses(null)).toBe(false);
  });
});
