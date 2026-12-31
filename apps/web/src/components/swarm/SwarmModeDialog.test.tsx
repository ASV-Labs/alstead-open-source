// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  EnvironmentId,
  ProviderInstanceId,
  type MemoryOutboundConsentRequest,
} from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SwarmModeDialog } from "./SwarmModeDialog";

const environments = [
  { environmentId: EnvironmentId.make("local"), label: "Mac Studio (Local)" },
  { environmentId: EnvironmentId.make("linux-gpu"), label: "Linux GPU" },
];

const providers = [
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    label: "Claude Code",
    models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
  },
  {
    instanceId: ProviderInstanceId.make("ollama"),
    label: "Ollama Local",
    models: [{ slug: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }],
  },
];

describe("SwarmModeDialog", () => {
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
    document.body.innerHTML = "";
  });

  it("renders Review/Compare patterns, isolated vs tools_research banner, slot limits, and launches", () => {
    const onLaunch = vi.fn();

    act(() => {
      root.render(
        <SwarmModeDialog
          open
          onOpenChange={vi.fn()}
          initialPrompt="Compare SQLite vs Postgres for local sync"
          environments={environments}
          providers={providers}
          onLaunch={onLaunch}
        />,
      );
    });

    expect(document.body.textContent).toContain("Swarm Mode");
    expect(document.body.textContent).toContain(
      "Prompt-only: excludes chat history, files, memory, and tools.",
    );

    // Switch to Tool-Enabled Research and verify banner updates honestly
    const toolsBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Tool-Enabled Research"),
    );
    expect(toolsBtn).toBeDefined();
    act(() => {
      toolsBtn!.click();
    });
    expect(document.body.textContent).toContain(
      "Grants read-only repo and research tools within project confinement",
    );

    // Add 4th, 5th slot in Review (max 5)
    const addBtn = () =>
      [...document.body.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("Add agent"),
      )!;
    act(() => {
      addBtn().click();
      addBtn().click();
      addBtn().click();
    });
    expect(document.body.querySelectorAll("[data-swarm-slot-index]")).toHaveLength(5);
    expect(addBtn().disabled).toBe(true);

    // Switch to Compare -> cap raises to 10
    const compareBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Compare (2–10)"),
    )!;
    act(() => {
      compareBtn.click();
    });
    expect(addBtn().disabled).toBe(false);

    const launchBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Launch Compare Swarm"),
    )!;
    act(() => {
      launchBtn.click();
    });

    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0]?.[0]).toMatchObject({
      prompt: "Compare SQLite vs Postgres for local sync",
      pattern: "compare",
      contextPolicy: "tools_research",
    });
    expect(onLaunch.mock.calls[0]?.[0].agents).toHaveLength(5);
  });

  it("renders OutboundMemoryConsentBanner when pendingConsent is provided and wires all 4 consent decisions", () => {
    const onResolveConsent = vi.fn();
    const consentRequest: MemoryOutboundConsentRequest = {
      consentId: "cns_swarm_1",
      destination: "web_search",
      providerLabel: "Claude Code",
      queryPreview: "Research best Rust web frameworks",
      memoryIds: ["mem-1"],
      memorySummaries: [
        {
          id: "mem-1",
          category: "preferences",
          title: "Backend stack",
          preview: "Prefer Effect and SQLite for local-first services.",
        },
      ],
    };

    act(() => {
      root.render(
        <SwarmModeDialog
          open
          onOpenChange={vi.fn()}
          initialPrompt="Research best Rust web frameworks"
          environments={environments}
          providers={providers}
          pendingConsent={consentRequest}
          onResolveConsent={onResolveConsent}
          onLaunch={vi.fn()}
        />,
      );
    });

    const banner = document.body.querySelector('[data-slot="outbound-memory-consent-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Backend stack");

    const launchBtn = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Launch Review Swarm"),
    );
    expect(launchBtn?.disabled).toBe(true);

    const clickDecision = (label: string) => {
      const btn = [...banner!.querySelectorAll("button")].find(
        (b) => b.textContent?.trim() === label,
      );
      expect(btn).toBeDefined();
      act(() => {
        btn!.click();
      });
    };

    clickDecision("Send once with memories");
    clickDecision("Send without memories");
    clickDecision("Always allow");
    clickDecision("Cancel");

    expect(onResolveConsent.mock.calls.map((c) => c[0])).toEqual([
      "send_once",
      "send_without_memories",
      "always_allow_provider",
      "cancel",
    ]);
  });
});
