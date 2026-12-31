// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MemoryCategory } from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MemoryBrainMap } from "./MemoryBrainMap";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("MemoryBrainMap", () => {
  it("lights up nodes with counts and invokes onSelectCategory when clicked", () => {
    const onSelect = vi.fn<(category: MemoryCategory | null) => void>();
    act(() => {
      root.render(
        <MemoryBrainMap
          categoryCounts={[
            { category: "identity", count: 3 },
            { category: "people", count: 0 },
            { category: "work", count: 2 },
            { category: "preferences", count: 1 },
          ]}
          selectedCategory={null}
          onSelectCategory={onSelect}
        />,
      );
    });

    const identityNode = container.querySelector('[data-category="identity"]');
    const peopleNode = container.querySelector('[data-category="people"]');
    expect(identityNode?.getAttribute("data-lit")).toBe("true");
    expect(peopleNode?.getAttribute("data-lit")).toBe("false");

    act(() => {
      identityNode?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith("identity");
  });
});
