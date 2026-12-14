// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CommandPaletteContent } from "./CommandPaletteContent";

describe("CommandPaletteContent responsive footer", () => {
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

  it("hides keyboard shortcut hints and footer chrome on narrow mobile viewports when no trailing action is present", async () => {
    await act(async () => {
      root.render(
        <CommandPaletteContent
          footerActionLabel="Select"
          showBackHint
          inputProps={{ placeholder: "New thread in..." }}
        >
          <div>Project list</div>
        </CommandPaletteContent>,
      );
    });

    const footer = container.querySelector<HTMLElement>('[data-slot="command-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).toContain("hidden");
    expect(footer?.className).toContain("sm:flex");

    const hintsContainer = footer?.firstElementChild as HTMLElement | null;
    expect(hintsContainer?.className).toContain("hidden");
    expect(hintsContainer?.className).toContain("sm:flex");
    expect(hintsContainer?.textContent).toContain("Esc");
    expect(hintsContainer?.textContent).toContain("Enter");
  });

  it("keeps the footer visible on mobile when a trailing action button is rendered while still hiding keyboard hints", async () => {
    await act(async () => {
      root.render(
        <CommandPaletteContent
          footerActionLabel="Select"
          footerTrailing={<button type="button">Open in Finder</button>}
          inputProps={{ placeholder: "Add project..." }}
        >
          <div>Folder browser</div>
        </CommandPaletteContent>,
      );
    });

    const footer = container.querySelector<HTMLElement>('[data-slot="command-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).not.toContain("hidden sm:flex");
    expect(footer?.className).toContain("max-sm:justify-end");
    expect(footer?.textContent).toContain("Open in Finder");

    const hintsContainer = footer?.firstElementChild as HTMLElement | null;
    expect(hintsContainer?.className).toContain("hidden");
    expect(hintsContainer?.className).toContain("sm:flex");
  });
});
