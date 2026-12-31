import { EnvironmentId, ProviderInstanceId } from "@alstead/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canAddSwarmAgent,
  canRemoveSwarmAgent,
  clampSwarmSlotsForPattern,
  createDefaultSwarmSlots,
  maxAgentsForSwarmPattern,
  minAgentsForSwarmPattern,
  swarmContextPolicyDescription,
  validateSwarmLaunchDraft,
} from "./swarmMode.ts";

const envId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("claudeAgent");

describe("swarmMode state helpers", () => {
  it("enforces Review (2..5) and Compare (2..10) bounds", () => {
    expect(minAgentsForSwarmPattern("review")).toBe(2);
    expect(maxAgentsForSwarmPattern("review")).toBe(5);
    expect(minAgentsForSwarmPattern("compare")).toBe(2);
    expect(maxAgentsForSwarmPattern("compare")).toBe(10);

    expect(canAddSwarmAgent("review", 5)).toBe(false);
    expect(canAddSwarmAgent("compare", 5)).toBe(true);
    expect(canAddSwarmAgent("compare", 10)).toBe(false);

    expect(canRemoveSwarmAgent("review", 2)).toBe(false);
    expect(canRemoveSwarmAgent("review", 3)).toBe(true);
  });

  it("clamps oversized compare slot lists when switching back to review", () => {
    const base = createDefaultSwarmSlots({
      environmentId: envId,
      instanceId,
      model: "claude-sonnet-4-6",
    });
    const seven = Array.from({ length: 7 }, (_, i) => ({
      ...base[0]!,
      slotId: `s-${i}`,
      roleName: `Agent ${i + 1}`,
    }));
    const clamped = clampSwarmSlotsForPattern(seven, "review");
    expect(clamped).toHaveLength(5);
  });

  it("validates prompts, slot counts, role names, and models", () => {
    const defaults = createDefaultSwarmSlots({
      environmentId: envId,
      instanceId,
      model: "claude-sonnet-4-6",
    });

    expect(
      validateSwarmLaunchDraft({ prompt: "   ", pattern: "review", agents: defaults }),
    ).toContain("Enter a prompt");

    expect(
      validateSwarmLaunchDraft({
        prompt: "Audit",
        pattern: "review",
        agents: [defaults[0]!],
      }),
    ).toContain("between 2 and 5");

    expect(
      validateSwarmLaunchDraft({
        prompt: "Audit",
        pattern: "review",
        agents: defaults,
      }),
    ).toBeNull();
  });

  it("provides honest isolation and tool-enabled research banners", () => {
    expect(swarmContextPolicyDescription("isolated").banner).toContain(
      "excludes chat history, files, memory, and tools",
    );
    expect(swarmContextPolicyDescription("tools_research").banner).toContain(
      "read-only repo and research tools",
    );
  });
});
