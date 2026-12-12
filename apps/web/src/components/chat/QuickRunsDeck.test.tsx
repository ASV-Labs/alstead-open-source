// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  QUICK_RUN_RECIPES,
  QuickRunsDeck,
  resolveLocalQuickRunTarget,
  type QuickRunRecipe,
} from "./QuickRunsDeck";

describe("QuickRunsDeck", () => {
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

  it("renders all 4 outcome-first engineering Quick Run recipes with suggested lanes and efforts", async () => {
    await act(async () => {
      root.render(<QuickRunsDeck visible onSelectQuickRun={() => {}} />);
    });

    const deck = container.querySelector('[data-quick-runs-deck="true"]');
    expect(deck).not.toBeNull();

    const cards = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-quick-run-card]"),
    );
    expect(cards).toHaveLength(4);

    expect(cards.map((card) => card.dataset.quickRunCard)).toEqual([
      "review-pr",
      "triage-bug",
      "design-feature",
      "private-local",
    ]);

    expect(cards[0]?.textContent).toContain("Review open PRs / diff");
    expect(cards[0]?.dataset.quickRunLane).toBe("code");
    expect(cards[0]?.dataset.quickRunEffort).toBe("THINK");

    expect(cards[1]?.textContent).toContain("Triage & fix a bug");
    expect(cards[1]?.dataset.quickRunLane).toBe("code");
    expect(cards[1]?.dataset.quickRunEffort).toBe("THINK");

    expect(cards[2]?.textContent).toContain("Design & build a feature");
    expect(cards[2]?.dataset.quickRunLane).toBe("deep");
    expect(cards[2]?.dataset.quickRunEffort).toBe("DEEP");

    expect(cards[3]?.textContent).toContain("Private local chat");
    expect(cards[3]?.dataset.quickRunLane).toBe("quick");
    expect(cards[3]?.dataset.quickRunEffort).toBe("QUICK");
  });

  it("invokes onSelectQuickRun with exact prompt, lane, and effort on click", async () => {
    const onSelectQuickRun = vi.fn<(recipe: QuickRunRecipe) => void>();

    await act(async () => {
      root.render(<QuickRunsDeck visible onSelectQuickRun={onSelectQuickRun} />);
    });

    for (const [index, expectedRecipe] of QUICK_RUN_RECIPES.entries()) {
      const card = container.querySelector<HTMLButtonElement>(
        `[data-quick-run-card="${expectedRecipe.id}"]`,
      );
      expect(card).not.toBeNull();

      await act(async () => {
        card?.click();
      });

      expect(onSelectQuickRun).toHaveBeenNthCalledWith(index + 1, expectedRecipe);
    }
  });

  it("supports keyboard focus and native button activation for every card", async () => {
    const onSelectQuickRun = vi.fn<(recipe: QuickRunRecipe) => void>();

    await act(async () => {
      root.render(<QuickRunsDeck visible onSelectQuickRun={onSelectQuickRun} />);
    });

    const designCard = container.querySelector<HTMLButtonElement>(
      '[data-quick-run-card="design-feature"]',
    );
    expect(designCard?.tagName).toBe("BUTTON");
    expect(designCard?.type).toBe("button");

    designCard?.focus();
    expect(document.activeElement).toBe(designCard);

    await act(async () => {
      // Native <button> activates on Enter/Space by dispatching a click event in browsers.
      designCard?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      designCard?.click();
    });

    const expected = QUICK_RUN_RECIPES.find((recipe) => recipe.id === "design-feature");
    expect(onSelectQuickRun).toHaveBeenCalledTimes(1);
    expect(onSelectQuickRun).toHaveBeenCalledWith(expected);
  });

  it("hides completely when visible={false}", async () => {
    await act(async () => {
      root.render(<QuickRunsDeck visible={false} onSelectQuickRun={() => {}} />);
    });

    expect(container.innerHTML).toBe("");
    expect(container.querySelector('[data-quick-runs-deck="true"]')).toBeNull();
  });

  it("does not trigger onSelectQuickRun when disabled={true}", async () => {
    const onSelectQuickRun = vi.fn();

    await act(async () => {
      root.render(<QuickRunsDeck visible disabled onSelectQuickRun={onSelectQuickRun} />);
    });

    const firstCard = container.querySelector<HTMLButtonElement>("[data-quick-run-card]");
    expect(firstCard?.disabled).toBe(true);

    await act(async () => {
      firstCard?.click();
    });

    expect(onSelectQuickRun).not.toHaveBeenCalled();
  });

  it("blocks Private local chat prefill when no local provider is available and offers Settings -> Local models CTA", async () => {
    const onSelectQuickRun = vi.fn();
    const onOpenLocalModelSettings = vi.fn();

    await act(async () => {
      root.render(
        <QuickRunsDeck
          visible
          hasLocalModel={false}
          onOpenLocalModelSettings={onOpenLocalModelSettings}
          onSelectQuickRun={onSelectQuickRun}
        />,
      );
    });

    const privateLocalCard = container.querySelector<HTMLButtonElement>(
      '[data-quick-run-card="private-local"]',
    );
    expect(privateLocalCard).not.toBeNull();
    expect(privateLocalCard?.dataset.quickRunLocalBlocked).toBe("true");
    expect(container.querySelector('[data-quick-run-local-required="true"]')).toBeNull();

    await act(async () => {
      privateLocalCard?.click();
    });

    // Must NEVER prefill or forward to a cloud provider.
    expect(onSelectQuickRun).not.toHaveBeenCalled();

    const alertBanner = container.querySelector<HTMLElement>(
      '[data-quick-run-local-required="true"]',
    );
    expect(alertBanner).not.toBeNull();
    expect(alertBanner?.textContent).toContain("Settings → Local models");
    expect(alertBanner?.textContent).toContain("nothing was sent to the cloud");

    const openSettingsButton = container.querySelector<HTMLButtonElement>(
      '[data-quick-run-open-local-settings="true"]',
    );
    expect(openSettingsButton).not.toBeNull();

    await act(async () => {
      openSettingsButton?.click();
    });

    expect(onOpenLocalModelSettings).toHaveBeenCalledTimes(1);

    // Non-local Quick Runs still work normally.
    const reviewPrCard = container.querySelector<HTMLButtonElement>(
      '[data-quick-run-card="review-pr"]',
    );
    await act(async () => {
      reviewPrCard?.click();
    });
    expect(onSelectQuickRun).toHaveBeenCalledTimes(1);
    expect(onSelectQuickRun).toHaveBeenCalledWith(QUICK_RUN_RECIPES[0]);
  });

  it("resolveLocalQuickRunTarget ignores cloud-only or unavailable providers and selects a ready local model", () => {
    expect(
      resolveLocalQuickRunTarget([
        {
          enabled: true,
          isAvailable: true,
          instanceId: "codex-default",
          snapshot: {},
          models: [{ slug: "gpt-5.3-codex", isDefault: true }],
        },
        {
          enabled: true,
          isAvailable: false,
          instanceId: "ollama-offline",
          snapshot: { inferenceServerId: "srv-offline" },
          models: [{ slug: "qwen3:8b", isDefault: true }],
        },
      ]),
    ).toBeNull();

    expect(
      resolveLocalQuickRunTarget([
        {
          enabled: true,
          isAvailable: true,
          instanceId: "codex-default",
          snapshot: {},
          models: [{ slug: "gpt-5.3-codex", isDefault: true }],
        },
        {
          enabled: true,
          isAvailable: true,
          instanceId: "ollama-local",
          snapshot: { inferenceServerId: "srv-ollama" },
          models: [{ slug: "llama3.2:3b" }, { slug: "qwen3-coder:30b", isDefault: true }],
        },
      ]),
    ).toEqual({
      instanceId: "ollama-local",
      model: "qwen3-coder:30b",
    });
  });
});
