// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EnvironmentId, type SwarmRunRecord } from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SwarmExecutionView } from "./SwarmExecutionView";

const completedReviewRun: SwarmRunRecord = {
  runId: "swarm-run-99",
  prompt: "Should we adopt SQLite WAL for local swarm persistence?",
  pattern: "review",
  contextPolicy: "tools_research",
  status: "completed",
  startedAt: "2026-12-30T10:00:00.000Z",
  completedAt: "2026-12-30T10:00:05.000Z",
  agentOutputs: [
    {
      slotId: "s1",
      roleName: "Architect",
      environmentId: EnvironmentId.make("local"),
      model: "claude-sonnet-4-6",
      status: "completed",
      draftText: "SQLite WAL gives great single-node durability.",
      reviewNotes: "Agreed on WAL; noted backup lock nuance.",
      disagreements: ["Single-writer lock under burst concurrency"],
      latencyMs: 1200,
    },
    {
      slotId: "s2",
      roleName: "Skeptic",
      environmentId: EnvironmentId.make("linux-gpu"),
      model: "qwen3-coder:30b",
      status: "completed",
      draftText: "Watch out for multi-host shared filesystems.",
      latencyMs: 850,
    },
  ],
  synthesizedAnswer:
    "Use SQLite WAL per local node and coordinate cross-node state in client-runtime.",
  unresolvedDisagreements: ["Single-writer lock under burst concurrency"],
};

describe("SwarmExecutionView", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders drafts, disagreement flags, cross-review notes, and synthesized answer", () => {
    act(() => {
      root.render(<SwarmExecutionView run={completedReviewRun} />);
    });

    expect(container.textContent).toContain("Swarm · Review");
    expect(container.textContent).toContain("Tool-Enabled Research");
    expect(container.textContent).toContain("Unresolved Disagreements (1)");
    expect(container.textContent).toContain("Single-writer lock under burst concurrency");
    expect(container.textContent).toContain(
      "Use SQLite WAL per local node and coordinate cross-node state in client-runtime.",
    );
    expect(container.textContent).toContain("SQLite WAL gives great single-node durability.");
    expect(container.textContent).toContain("Cross-review notes");
  });

  it("renders Cancel button when active and triggers onCancel", () => {
    const onCancel = vi.fn();
    act(() => {
      root.render(
        <SwarmExecutionView
          run={{
            ...completedReviewRun,
            status: "running",
            completedAt: null,
            synthesizedAnswer: null,
            unresolvedDisagreements: [],
          }}
          onCancel={onCancel}
        />,
      );
    });

    const cancelBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Cancel run"),
    );
    expect(cancelBtn).toBeDefined();
    act(() => {
      cancelBtn!.click();
    });
    expect(onCancel).toHaveBeenCalledWith("swarm-run-99");
  });
});
