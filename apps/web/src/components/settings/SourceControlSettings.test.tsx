// @vitest-environment jsdom
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => ({
  serverWatchlist: [] as string[],
  updateScopedSettings: vi.fn(),
}));

vi.mock("./useScopedSettings", () => ({
  useScopedSettings: (selector?: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown) => {
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      securityScanWatchlist: mockState.serverWatchlist,
    };
    return selector ? selector(settings) : settings;
  },
  useUpdateScopedSettings: () => mockState.updateScopedSettings,
}));

import {
  getSecurityScanPreferences,
  resetSecurityScanPreferencesCacheForTest,
  updateSecurityScanPreferences,
} from "~/lib/securityScanPrefs";
import { SecurityScanSettingsSection } from "./SourceControlSettings";

function setNativeInputValue(element: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SecurityScanSettingsSection Custom Watchlist server sync (P1-3)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    resetSecurityScanPreferencesCacheForTest();
    mockState.serverWatchlist = [];
    mockState.updateScopedSettings.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    window.localStorage.clear();
    resetSecurityScanPreferencesCacheForTest();
    vi.unstubAllGlobals();
  });

  it("hydrates Custom Watchlist from serverSettings.securityScanWatchlist in a fresh browser", async () => {
    mockState.serverWatchlist = ["ProjectFalcon", "acme.internal"];

    await act(async () => {
      root.render(<SecurityScanSettingsSection />);
    });

    expect(getSecurityScanPreferences().customKeywords).toEqual(["ProjectFalcon", "acme.internal"]);
    expect(container.textContent).toContain("ProjectFalcon");
    expect(container.textContent).toContain("acme.internal");
    expect(mockState.updateScopedSettings).not.toHaveBeenCalled();
  });

  it("syncs added, removed, and cleared Custom Watchlist terms to both localStorage and server settings", async () => {
    await act(async () => {
      root.render(<SecurityScanSettingsSection />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Add custom watchlist keyword"]',
    );
    const form = input?.closest("form");
    expect(input).not.toBeNull();
    expect(form).not.toBeNull();

    // Add two terms.
    await act(async () => {
      if (input) setNativeInputValue(input, "ProjectFalcon, acme.internal");
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(getSecurityScanPreferences().customKeywords).toEqual(["ProjectFalcon", "acme.internal"]);
    expect(mockState.updateScopedSettings).toHaveBeenLastCalledWith({
      securityScanWatchlist: ["ProjectFalcon", "acme.internal"],
    });

    // Remove one term.
    const removeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove ProjectFalcon from watchlist"]',
    );
    expect(removeButton).not.toBeNull();
    await act(async () => {
      removeButton?.click();
    });

    expect(getSecurityScanPreferences().customKeywords).toEqual(["acme.internal"]);
    expect(mockState.updateScopedSettings).toHaveBeenLastCalledWith({
      securityScanWatchlist: ["acme.internal"],
    });

    // Clear all terms — must update server to [] and NOT resurrect stale serverWatchlist.
    mockState.serverWatchlist = ["acme.internal"];
    const clearButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Clear all",
    );
    expect(clearButton).not.toBeNull();
    await act(async () => {
      clearButton?.click();
    });

    expect(getSecurityScanPreferences().customKeywords).toEqual([]);
    expect(mockState.updateScopedSettings).toHaveBeenLastCalledWith({
      securityScanWatchlist: [],
    });
  });

  it("preserves existing localStorage watchlist terms without overwriting from server", async () => {
    updateSecurityScanPreferences({ customKeywords: ["LocalTerm"] });
    mockState.serverWatchlist = ["ServerOnlyTerm"];

    await act(async () => {
      root.render(<SecurityScanSettingsSection />);
    });

    expect(getSecurityScanPreferences().customKeywords).toEqual(["LocalTerm"]);
  });
});
