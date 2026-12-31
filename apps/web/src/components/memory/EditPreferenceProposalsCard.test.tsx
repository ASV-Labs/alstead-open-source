// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EditLearningProposal } from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { EditPreferenceProposalsCard } from "./EditPreferenceProposalsCard";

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

describe("EditPreferenceProposalsCard", () => {
  it("renders pending edit proposals and emits accept / dismiss callbacks", () => {
    const onResolve = vi.fn<(id: string, decision: "accept" | "dismiss") => void>();
    const proposal: EditLearningProposal = {
      id: "ep_1",
      category: "preferences",
      title: "Prefer type aliases",
      content: "Use TypeScript `type` aliases instead of `interface`.",
      evidenceSummary: "Converted interface to type in src/types.ts.",
      createdAt: "2026-12-30T00:00:00.000Z",
      status: "pending",
    };

    act(() => {
      root.render(<EditPreferenceProposalsCard proposals={[proposal]} onResolve={onResolve} />);
    });

    expect(container.textContent).toContain("Prefer type aliases");
    expect(container.textContent).toContain("Converted interface to type in src/types.ts.");

    const buttons = Array.from(container.querySelectorAll("button"));
    act(() => {
      buttons.find((b) => b.textContent?.includes("Accept to Memory"))?.click();
      buttons.find((b) => b.textContent?.includes("Dismiss"))?.click();
    });

    expect(onResolve.mock.calls).toEqual([
      ["ep_1", "accept"],
      ["ep_1", "dismiss"],
    ]);
  });
});
