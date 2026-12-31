// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EnvironmentId, ProviderInstanceId, type SavedSwarmPreset } from "@alstead/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { SavedSwarmsDrawer } from "./SavedSwarmsDrawer";

const sampleAgents = [
  {
    slotId: "s1",
    roleName: "Reviewer",
    instructions: "Review",
    environmentId: EnvironmentId.make("local"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-sonnet-4-6",
  },
  {
    slotId: "s2",
    roleName: "Auditor",
    instructions: "Audit",
    environmentId: EnvironmentId.make("local"),
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  },
];

const presets: SavedSwarmPreset[] = [
  {
    id: "builtin-review-my-code",
    name: "Review my code",
    description: "Code review team",
    pattern: "review",
    contextPolicy: "tools_research",
    builtin: true,
    agents: sampleAgents,
    updatedAt: "2026-12-30T00:00:00.000Z",
  },
  {
    id: "builtin-weigh-stack-idea",
    name: "Weigh a stack idea",
    description: "Architecture team",
    pattern: "review",
    contextPolicy: "isolated",
    builtin: true,
    agents: sampleAgents,
    updatedAt: "2026-12-30T00:00:00.000Z",
  },
  {
    id: "builtin-help-me-decide",
    name: "Help me decide",
    description: "Decision compare",
    pattern: "compare",
    contextPolicy: "isolated",
    builtin: true,
    agents: sampleAgents,
    updatedAt: "2026-12-30T00:00:00.000Z",
  },
  {
    id: "builtin-research-brief",
    name: "Research brief",
    description: "Research synthesis",
    pattern: "review",
    contextPolicy: "tools_research",
    builtin: true,
    agents: sampleAgents,
    updatedAt: "2026-12-30T00:00:00.000Z",
  },
  {
    id: "custom-team-1",
    name: "My Perf Team",
    description: "Benchmark reviewers",
    pattern: "compare",
    contextPolicy: "isolated",
    builtin: false,
    agents: sampleAgents,
    updatedAt: "2026-12-30T01:00:00.000Z",
  },
];

describe("SavedSwarmsDrawer", () => {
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

  it("renders all 4 built-in templates and custom team CRUD actions", () => {
    const onSelectPreset = vi.fn();
    const onSavePreset = vi.fn();
    const onDeletePreset = vi.fn();

    act(() => {
      root.render(
        <SavedSwarmsDrawer
          open
          onOpenChange={vi.fn()}
          presets={presets}
          onSelectPreset={onSelectPreset}
          onSavePreset={onSavePreset}
          onDeletePreset={onDeletePreset}
        />,
      );
    });

    expect(document.body.textContent).toContain("Review my code");
    expect(document.body.textContent).toContain("Weigh a stack idea");
    expect(document.body.textContent).toContain("Help me decide");
    expect(document.body.textContent).toContain("Research brief");
    expect(document.body.textContent).toContain("My Perf Team");

    // Delete custom team
    const deleteBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete My Perf Team"]',
    );
    expect(deleteBtn).not.toBeNull();
    act(() => {
      deleteBtn!.click();
    });
    expect(onDeletePreset).toHaveBeenCalledWith("custom-team-1");

    // Built-in templates have no delete button
    expect(document.body.querySelector('button[aria-label="Delete Review my code"]')).toBeNull();

    // Clone built-in template opens editor and saves custom preset
    const cloneBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Clone Review my code"]',
    );
    act(() => {
      cloneBtn!.click();
    });
    const form = document.body.querySelector<HTMLFormElement>('[data-saved-swarm-editor="true"]');
    expect(form).not.toBeNull();

    act(() => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSavePreset).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Review my code (Copy)",
        pattern: "review",
        contextPolicy: "tools_research",
      }),
    );
  });
});
