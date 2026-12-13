// @vitest-environment jsdom
import {
  EnvironmentId,
  type CoworkEscalation,
  type CoworkGuestSession,
  type CoworkProjectPolicy,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CoworkSettingsSection,
  L4_CONFIRMATION_PHRASE,
  type CoworkSettingsRpcClient,
} from "./CoworkSettingsSection";

const envId = EnvironmentId.make("env-cowork-settings-test");

const samplePolicy: CoworkProjectPolicy = {
  projectCwd: "/workspace/alstead",
  projectName: "Alstead",
  agentHandle: "@alstead",
  accessTier: "L1",
  publishedSummary: "Initial L1 concierge notes.",
  allowedHandles: ["@alice"],
  preferLocalModel: true,
  enforceOutboundScrubber: true,
  dailyQueryCapPerCaller: 50,
  defaultLeaseHours: 8,
  updatedAt: "2026-12-13T10:00:00.000Z",
};

const sampleSession: CoworkGuestSession = {
  sessionId: "sess_alice_1",
  projectCwd: "/workspace/alstead",
  projectName: "Alstead",
  ownerKind: "coworker",
  ownerHandle: "@alice",
  delegatedByHandle: "@alice",
  agentId: "agent-alice",
  agentDisplayName: "Alice's Agent",
  provider: "claudeAgent",
  model: "claude-sonnet-4-6",
  accessTier: "L3",
  worktreeRelPath: ".alstead/guest-worktrees/alice/fix-auth",
  branchName: "cowork/alice/fix-auth",
  status: "active",
  createdAt: "2026-12-13T10:00:00.000Z",
  updatedAt: "2026-12-13T10:00:00.000Z",
  leaseExpiresAt: null,
};

const sampleEscalation: CoworkEscalation = {
  escalationId: "esc_bob_1",
  projectCwd: "/workspace/alstead",
  projectName: "Alstead",
  agentHandle: "@alstead",
  callerHandle: "@bob",
  question: "What is the default lease duration for guest worktrees?",
  draftAnswer: "Probably 8 hours.",
  resolutionAnswer: null,
  status: "open",
  createdAt: "2026-12-13T11:00:00.000Z",
  resolvedAt: null,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function setNativeInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("CoworkSettingsSection", () => {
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

  it("gates L4 Trusted Co-Operator behind typed NO RULES confirmation and submits confirmFullAccess", async () => {
    const upsertPolicy = vi.fn<CoworkSettingsRpcClient["upsertPolicy"]>(async (input) => ({
      ...samplePolicy,
      accessTier: input.accessTier,
      preferLocalModel: input.preferLocalModel ?? true,
      enforceOutboundScrubber: input.enforceOutboundScrubber ?? true,
      publishedSummary: input.publishedSummary ?? "",
    }));
    const rpcClient: CoworkSettingsRpcClient = {
      listPolicies: vi.fn(async () => [samplePolicy]),
      upsertPolicy,
      listGuestSessions: vi.fn(async () => []),
      freezeGuestSession: vi.fn(async () => sampleSession),
      revokeGuestSession: vi.fn(async () => ({ ...sampleSession, status: "revoked" as const })),
      listEscalations: vi.fn(async () => []),
      resolveEscalation: vi.fn(async () => ({ ...sampleEscalation, status: "answered" as const })),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <CoworkSettingsSection
            environmentId={envId}
            projectsOverride={[{ cwd: "/workspace/alstead", name: "Alstead" }]}
            rpcClient={rpcClient}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    // Click L4 tier
    const l4Radio = container.querySelector<HTMLButtonElement>('[data-cowork-tier-option="L4"]');
    await act(async () => {
      l4Radio?.click();
    });

    expect(container.querySelector('[data-cowork-l4-gate="true"]')).not.toBeNull();
    const saveButton = container.querySelector<HTMLButtonElement>(
      '[data-cowork-save-policy="true"]',
    );
    expect(saveButton?.disabled).toBe(true);

    // Type wrong confirmation text -> stays disabled
    const confirmInput = container.querySelector<HTMLInputElement>(
      '[data-cowork-l4-confirm-input="true"]',
    );
    await act(async () => {
      if (confirmInput) setNativeInputValue(confirmInput, "no rules");
    });
    expect(saveButton?.disabled).toBe(true);

    // Type exact "NO RULES" -> enables submit
    await act(async () => {
      if (confirmInput) setNativeInputValue(confirmInput, L4_CONFIRMATION_PHRASE);
    });
    expect(saveButton?.disabled).toBe(false);

    await act(async () => {
      saveButton?.click();
      await flushMicrotasks();
    });

    expect(upsertPolicy).toHaveBeenCalledTimes(1);
    expect(upsertPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectCwd: "/workspace/alstead",
        accessTier: "L4",
        confirmFullAccess: true,
      }),
    );
  });

  it("renders Outbound Secret Scrubber as locked Always On — Non-Negotiable with no toggle", async () => {
    const upsertPolicy = vi.fn<CoworkSettingsRpcClient["upsertPolicy"]>(async () => samplePolicy);
    const rpcClient: CoworkSettingsRpcClient = {
      listPolicies: vi.fn(async () => [samplePolicy]),
      upsertPolicy,
      listGuestSessions: vi.fn(async () => []),
      freezeGuestSession: vi.fn(async () => sampleSession),
      revokeGuestSession: vi.fn(async () => ({ ...sampleSession, status: "revoked" as const })),
      listEscalations: vi.fn(async () => []),
      resolveEscalation: vi.fn(async () => ({ ...sampleEscalation, status: "answered" as const })),
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <CoworkSettingsSection
            environmentId={envId}
            projectsOverride={[{ cwd: "/workspace/alstead", name: "Alstead" }]}
            rpcClient={rpcClient}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-cowork-scrubber-toggle="true"]')).toBeNull();
    expect(container.querySelector('[data-cowork-scrubber-warning="true"]')).toBeNull();
    const lockedRow = container.querySelector('[data-cowork-scrubber-locked="true"]');
    expect(lockedRow).not.toBeNull();
    expect(lockedRow?.textContent).toContain("Always On — Non-Negotiable");

    const saveButton = container.querySelector<HTMLButtonElement>(
      '[data-cowork-save-policy="true"]',
    );
    await act(async () => {
      saveButton?.click();
      await flushMicrotasks();
    });
    expect(upsertPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        enforceOutboundScrubber: true,
      }),
    );
  });

  it("freezes and revokes active guest worktrees and resolves open escalations into Concierge memory", async () => {
    const freezeGuestSession = vi.fn<CoworkSettingsRpcClient["freezeGuestSession"]>(async () => ({
      ...sampleSession,
      status: "frozen",
    }));
    const revokeGuestSession = vi.fn<CoworkSettingsRpcClient["revokeGuestSession"]>(async () => ({
      ...sampleSession,
      status: "revoked",
    }));
    const resolveEscalation = vi.fn<CoworkSettingsRpcClient["resolveEscalation"]>(async () => ({
      ...sampleEscalation,
      status: "answered",
      resolutionAnswer: "Default guest lease is 8 hours.",
    }));
    const rpcClient: CoworkSettingsRpcClient = {
      listPolicies: vi.fn(async () => [samplePolicy]),
      upsertPolicy: vi.fn(async () => samplePolicy),
      listGuestSessions: vi.fn(async () => [sampleSession]),
      freezeGuestSession,
      revokeGuestSession,
      listEscalations: vi.fn(async () => [sampleEscalation]),
      resolveEscalation,
    };

    await act(async () => {
      root.render(
        <RegistryProvider>
          <CoworkSettingsSection
            environmentId={envId}
            projectsOverride={[{ cwd: "/workspace/alstead", name: "Alstead" }]}
            rpcClient={rpcClient}
          />
        </RegistryProvider>,
      );
      await flushMicrotasks();
    });

    // Freeze guest session
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-worktree-owner-freeze="sess_alice_1"]')
        ?.click();
      await flushMicrotasks();
    });
    expect(freezeGuestSession).toHaveBeenCalledWith("sess_alice_1");
    expect(
      container.querySelector('[data-cowork-guest-row="sess_alice_1"]')?.textContent,
    ).toContain("Frozen · @alice");

    // Revoke guest session
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-worktree-owner-revoke="sess_alice_1"]')
        ?.click();
      await flushMicrotasks();
    });
    expect(revokeGuestSession).toHaveBeenCalledWith("sess_alice_1");
    expect(container.querySelector('[data-cowork-guests-empty="true"]')).not.toBeNull();

    // Answer & Save to Concierge Memory
    const answerBox = container.querySelector<HTMLTextAreaElement>(
      '[data-cowork-escalation-input="esc_bob_1"]',
    );
    await act(async () => {
      if (answerBox) setNativeInputValue(answerBox, "Default guest lease is 8 hours.");
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-cowork-escalation-save-memory="esc_bob_1"]')
        ?.click();
      await flushMicrotasks();
    });
    expect(resolveEscalation).toHaveBeenCalledWith({
      escalationId: "esc_bob_1",
      status: "answered",
      resolutionAnswer: "Default guest lease is 8 hours.",
      saveToConciergeMemory: true,
    });
    expect(container.querySelector('[data-cowork-escalations-empty="true"]')).not.toBeNull();
  });
});
