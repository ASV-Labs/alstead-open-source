// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type CompareSessionState,
} from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { InlineComparePanel } from "./InlineComparePanel";

const sampleSession: CompareSessionState = {
  compareId: "cmp-123",
  projectId: ProjectId.make("proj-1"),
  targets: [
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
      displayName: "Claude Sonnet 4.6",
    },
    {
      instanceId: ProviderInstanceId.make("ollama"),
      model: "qwen3-coder:30b",
      displayName: "Qwen3 Coder 30B",
    },
  ],
  rounds: [
    {
      roundId: "round-1",
      prompt: "Explain effect layers concisely",
      createdAt: "2026-12-30T10:00:00.000Z",
      responses: [
        {
          targetKey: "claudeAgent::claude-sonnet-4-6",
          target: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
            displayName: "Claude Sonnet 4.6",
          },
          threadId: ThreadId.make("thread-claude"),
          status: "completed",
          content: "Layers compose dependency graphs safely.",
          latencyMs: 1420,
          tokensPerSecond: 48.2,
          costUsd: 0.0042,
        },
        {
          targetKey: "ollama::qwen3-coder:30b",
          target: {
            instanceId: ProviderInstanceId.make("ollama"),
            model: "qwen3-coder:30b",
            displayName: "Qwen3 Coder 30B",
          },
          threadId: ThreadId.make("thread-ollama"),
          status: "completed",
          content: "Layers build scoped services in Effect.",
          latencyMs: 680,
          tokensPerSecond: 72.4,
          costUsd: 0,
        },
      ],
    },
  ],
  winnerTargetKey: null,
  collapsedThreadId: null,
};

describe("InlineComparePanel", () => {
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

  it("renders side-by-side columns with tok/s, latency, cost badges, and triggers Continue with this model", () => {
    const onSelectWinner = vi.fn();
    const onSendFollowUp = vi.fn();

    act(() => {
      root.render(
        <InlineComparePanel
          session={sampleSession}
          onSelectWinner={onSelectWinner}
          onSendFollowUp={onSendFollowUp}
        />,
      );
    });

    expect(container.textContent).toContain("Claude Sonnet 4.6");
    expect(container.textContent).toContain("Qwen3 Coder 30B");
    expect(container.textContent).toContain("48.2 tok/s");
    expect(container.textContent).toContain("1.4s");
    expect(container.textContent).toContain("$0.0042");
    expect(container.textContent).toContain("72.4 tok/s");
    expect(container.textContent).toContain("680 ms");
    expect(container.textContent).toContain("$0.00");
    expect(container.textContent).toContain("Follow-ups broadcast to all 2 active models");

    const buttons = [...container.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("Continue with this model"),
    );
    expect(buttons).toHaveLength(2);

    act(() => {
      buttons[1]!.click();
    });
    expect(onSelectWinner).toHaveBeenCalledWith("ollama::qwen3-coder:30b");
  });

  it("locks follow-ups and winner buttons once a winner is selected", () => {
    act(() => {
      root.render(
        <InlineComparePanel
          session={{
            ...sampleSession,
            winnerTargetKey: "ollama::qwen3-coder:30b",
            collapsedThreadId: ThreadId.make("thread-ollama"),
          }}
          onSelectWinner={vi.fn()}
          onSendFollowUp={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Winner selected");
    expect(container.textContent).toContain("Selected winner");
    expect(container.querySelector('input[aria-label="Broadcast follow-up prompt"]')).toBeNull();
  });
});
