// @vitest-environment jsdom
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  EFFORT_PRESETS,
  EffortPresetPills,
  findReasoningEffortDescriptor,
  inferEffortPresetFromProviderEffort,
  mapEffortPresetToProviderEffort,
  type EffortPreset,
} from "./EffortPresetPills";

describe("mapEffortPresetToProviderEffort", () => {
  it("maps Claude efforts (low / medium / high / max) deterministically", () => {
    const claudeEfforts = ["low", "medium", "high", "max"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", claudeEfforts)).toBe("low");
    expect(mapEffortPresetToProviderEffort("THINK", claudeEfforts)).toBe("medium");
    expect(mapEffortPresetToProviderEffort("DEEP", claudeEfforts)).toBe("max");
  });

  it("maps Codex efforts (low / medium / high / xhigh) deterministically", () => {
    const codexEfforts = ["low", "medium", "high", "xhigh"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", codexEfforts)).toBe("low");
    expect(mapEffortPresetToProviderEffort("THINK", codexEfforts)).toBe("medium");
    expect(mapEffortPresetToProviderEffort("DEEP", codexEfforts)).toBe("xhigh");

    const codexExtended = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", codexExtended)).toBe("none");
    expect(mapEffortPresetToProviderEffort("THINK", codexExtended)).toBe("medium");
    expect(mapEffortPresetToProviderEffort("DEEP", codexExtended)).toBe("xhigh");
  });

  it("maps Gemini efforts (minimal / low / medium / high and low / high)", () => {
    const geminiEfforts = ["minimal", "low", "medium", "high"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", geminiEfforts)).toBe("minimal");
    expect(mapEffortPresetToProviderEffort("THINK", geminiEfforts)).toBe("medium");
    expect(mapEffortPresetToProviderEffort("DEEP", geminiEfforts)).toBe("high");

    const geminiTwoTier = ["low", "high"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", geminiTwoTier)).toBe("low");
    expect(mapEffortPresetToProviderEffort("THINK", geminiTwoTier)).toBe("high");
    expect(mapEffortPresetToProviderEffort("DEEP", geminiTwoTier)).toBe("high");
  });

  it("handles local models across empty, single, binary, and custom effort lists", () => {
    for (const preset of EFFORT_PRESETS) {
      expect(mapEffortPresetToProviderEffort(preset, [])).toBeNull();
      expect(mapEffortPresetToProviderEffort(preset, ["default"])).toBe("default");
    }

    const binaryLocal = ["none", "thinking"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", binaryLocal)).toBe("none");
    expect(mapEffortPresetToProviderEffort("THINK", binaryLocal)).toBe("thinking");
    expect(mapEffortPresetToProviderEffort("DEEP", binaryLocal)).toBe("thinking");

    const namedLocal = ["fast", "balanced", "ultra"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", namedLocal)).toBe("fast");
    expect(mapEffortPresetToProviderEffort("THINK", namedLocal)).toBe("balanced");
    expect(mapEffortPresetToProviderEffort("DEEP", namedLocal)).toBe("ultra");
  });

  it("matches case-insensitively while preserving the provider's canonical option ID", () => {
    const mixedCase = ["Low", "Medium", "Ultra"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", mixedCase)).toBe("Low");
    expect(mapEffortPresetToProviderEffort("THINK", mixedCase)).toBe("Medium");
    expect(mapEffortPresetToProviderEffort("DEEP", mixedCase)).toBe("Ultra");
  });

  it("falls back positionally for unrecognized custom effort scales", () => {
    const custom = ["tier-1", "tier-2", "tier-3"] as const;
    expect(mapEffortPresetToProviderEffort("QUICK", custom)).toBe("tier-1");
    expect(mapEffortPresetToProviderEffort("THINK", custom)).toBe("tier-2");
    expect(mapEffortPresetToProviderEffort("DEEP", custom)).toBe("tier-3");
  });
});

describe("inferEffortPresetFromProviderEffort", () => {
  it.each(["low", "minimal", "none", "fast", "off", "LOW"])("infers QUICK from %s", (effort) => {
    expect(inferEffortPresetFromProviderEffort(effort)).toBe("QUICK");
  });

  it.each(["medium", "default", "balanced", "standard", "thinking", "Medium"])(
    "infers THINK from %s",
    (effort) => {
      expect(inferEffortPresetFromProviderEffort(effort)).toBe("THINK");
    },
  );

  it.each(["high", "xhigh", "max", "ultra", "ultrathink", "DEEP"])(
    "infers DEEP from %s",
    (effort) => {
      expect(inferEffortPresetFromProviderEffort(effort)).toBe("DEEP");
    },
  );

  it("returns null for empty, nullish, or unknown effort strings", () => {
    expect(inferEffortPresetFromProviderEffort(null)).toBeNull();
    expect(inferEffortPresetFromProviderEffort(undefined)).toBeNull();
    expect(inferEffortPresetFromProviderEffort("   ")).toBeNull();
    expect(inferEffortPresetFromProviderEffort("custom-unrecognized")).toBeNull();
  });

  it("respects model-specific effort catalogs when provided", () => {
    const codexEfforts = ["low", "medium", "high", "xhigh"] as const;
    expect(inferEffortPresetFromProviderEffort("low", codexEfforts)).toBe("QUICK");
    expect(inferEffortPresetFromProviderEffort("medium", codexEfforts)).toBe("THINK");
    expect(inferEffortPresetFromProviderEffort("xhigh", codexEfforts)).toBe("DEEP");
  });
});

describe("findReasoningEffortDescriptor", () => {
  it("picks known reasoning descriptors and ignores context window or boolean toggles", () => {
    const descriptors: ProviderOptionDescriptor[] = [
      {
        id: "contextWindow",
        label: "Context Window",
        type: "select",
        options: [{ id: "1m", label: "1M" }],
      },
      {
        id: "fastMode",
        label: "Fast Mode",
        type: "boolean",
        currentValue: false,
      },
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "xhigh", label: "Extra High" },
        ],
      },
    ];

    expect(findReasoningEffortDescriptor(descriptors)?.id).toBe("reasoningEffort");
    expect(findReasoningEffortDescriptor(descriptors.slice(0, 2))).toBeNull();
  });
});

describe("EffortPresetPills component", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders all 3 pills with accurate aria-pressed state and triggers mapped effort on click", async () => {
    const onSelectPreset = vi.fn<(preset: EffortPreset, mappedEffort: string | null) => void>();

    await act(async () => {
      root.render(
        <EffortPresetPills
          activePreset="THINK"
          availableEfforts={["low", "medium", "high", "max"]}
          onSelectPreset={onSelectPreset}
        />,
      );
    });

    const group = container.querySelector('[role="group"][data-effort-preset-pills="true"]');
    expect(group).not.toBeNull();

    const quickButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="QUICK"]');
    const thinkButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="THINK"]');
    const deepButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="DEEP"]');

    expect(quickButton?.textContent).toBe("QUICK");
    expect(thinkButton?.textContent).toBe("THINK");
    expect(deepButton?.textContent).toBe("DEEP");

    expect(quickButton?.getAttribute("aria-pressed")).toBe("false");
    expect(thinkButton?.getAttribute("aria-pressed")).toBe("true");
    expect(deepButton?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      deepButton?.click();
    });
    expect(onSelectPreset).toHaveBeenNthCalledWith(1, "DEEP", "max");

    await act(async () => {
      quickButton?.click();
    });
    expect(onSelectPreset).toHaveBeenNthCalledWith(2, "QUICK", "low");
  });

  it("supports horizontal ArrowRight / ArrowLeft focus navigation between pills", async () => {
    await act(async () => {
      root.render(
        <EffortPresetPills
          activePreset="QUICK"
          availableEfforts={["low", "medium", "high", "xhigh"]}
          onSelectPreset={() => {}}
        />,
      );
    });

    const quickButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="QUICK"]');
    const thinkButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="THINK"]');
    const deepButton = container.querySelector<HTMLButtonElement>('[data-effort-preset="DEEP"]');

    quickButton?.focus();
    expect(document.activeElement).toBe(quickButton);

    await act(async () => {
      quickButton?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(thinkButton);

    await act(async () => {
      thinkButton?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(deepButton);

    await act(async () => {
      deepButton?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(thinkButton);
  });

  it("disables pills and suppresses callbacks when local model exposes no effort options", async () => {
    const onSelectPreset = vi.fn();

    await act(async () => {
      root.render(
        <EffortPresetPills
          activePreset={null}
          availableEfforts={[]}
          onSelectPreset={onSelectPreset}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-pressed")).toBe("false");
    }

    await act(async () => {
      buttons[0]?.click();
    });
    expect(onSelectPreset).not.toHaveBeenCalled();
  });
});
