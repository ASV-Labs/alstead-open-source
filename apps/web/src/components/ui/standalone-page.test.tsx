// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { StandalonePage } from "./standalone-page";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("StandalonePage", () => {
  it("establishes a vertical scrollport and centers the card via auto margins so tall forms never clip", async () => {
    await act(async () => {
      root.render(
        <StandalonePage tone="brand" masthead={<header data-testid="masthead">Brand</header>}>
          <form>
            <button type="submit">Approve</button>
          </form>
        </StandalonePage>,
      );
    });

    const scrollport = container.firstElementChild;
    expect(scrollport).not.toBeNull();
    expect(scrollport?.className).toContain("h-full");
    expect(scrollport?.className).toContain("overflow-y-auto");
    expect(scrollport?.className).not.toContain("overflow-hidden");

    const section = container.querySelector("section");
    expect(section).not.toBeNull();
    expect(section?.className).toContain("my-auto");
    expect(container.querySelector('[data-testid="masthead"]')?.textContent).toBe("Brand");
    expect(container.querySelector("button")?.textContent).toBe("Approve");
  });
});
