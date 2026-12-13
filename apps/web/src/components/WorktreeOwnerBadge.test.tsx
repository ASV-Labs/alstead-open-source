// @vitest-environment jsdom
import type { CoworkGuestSession } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { WorktreeOwnerBadge } from "./WorktreeOwnerBadge";

function makeGuestSession(overrides: Partial<CoworkGuestSession> = {}): CoworkGuestSession {
  return {
    sessionId: "sess_alice_01",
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
    ...overrides,
  };
}

describe("WorktreeOwnerBadge", () => {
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

  it("hides by default for local branches and renders Local when showLocal is true", async () => {
    await act(async () => {
      root.render(<WorktreeOwnerBadge branchName="main" />);
    });
    expect(container.innerHTML).toBe("");

    await act(async () => {
      root.render(<WorktreeOwnerBadge branchName="main" showLocal />);
    });
    const wrapper = container.querySelector<HTMLElement>('[data-worktree-owner-badge="true"]');
    expect(wrapper?.dataset.worktreeOwnerKind).toBe("local");
    expect(wrapper?.textContent).toBe("Local");
  });

  it("renders guest owner pill from cowork/ branch name even without a live session", async () => {
    await act(async () => {
      root.render(<WorktreeOwnerBadge branchName="cowork/alice/fix-auth" />);
    });

    const wrapper = container.querySelector<HTMLElement>('[data-worktree-owner-badge="true"]');
    expect(wrapper?.dataset.worktreeOwnerKind).toBe("guest");
    expect(wrapper?.dataset.worktreeOwnerTier).toBe("L3");
    expect(wrapper?.dataset.worktreeOwnerStatus).toBe("active");
    expect(wrapper?.textContent).toContain("Guest · @alice · L3");
    expect(container.querySelector("[data-worktree-owner-freeze]")).toBeNull();
    expect(container.querySelector("[data-worktree-owner-revoke]")).toBeNull();
  });

  it("renders L4 badge styling and invokes inline Freeze and Revoke actions for active sessions", async () => {
    const onFreeze = vi.fn();
    const onRevoke = vi.fn();
    const session = makeGuestSession({
      sessionId: "sess_bob_l4",
      ownerHandle: "bob",
      accessTier: "L4",
    });

    await act(async () => {
      root.render(
        <WorktreeOwnerBadge
          branchName={session.branchName}
          guestSession={session}
          onFreeze={onFreeze}
          onRevoke={onRevoke}
        />,
      );
    });

    const wrapper = container.querySelector<HTMLElement>('[data-worktree-owner-badge="true"]');
    expect(wrapper?.dataset.worktreeOwnerTier).toBe("L4");
    expect(wrapper?.textContent).toContain("Guest · @bob · L4");

    const freezeButton = container.querySelector<HTMLButtonElement>(
      '[data-worktree-owner-freeze="sess_bob_l4"]',
    );
    const revokeButton = container.querySelector<HTMLButtonElement>(
      '[data-worktree-owner-revoke="sess_bob_l4"]',
    );
    expect(freezeButton).not.toBeNull();
    expect(revokeButton).not.toBeNull();

    await act(async () => {
      freezeButton?.click();
      revokeButton?.click();
    });

    expect(onFreeze).toHaveBeenCalledTimes(1);
    expect(onFreeze).toHaveBeenCalledWith("sess_bob_l4");
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith("sess_bob_l4");
  });

  it("renders Frozen status without Freeze button while keeping Revoke available", async () => {
    const onFreeze = vi.fn();
    const onRevoke = vi.fn();
    const session = makeGuestSession({ status: "frozen" });

    await act(async () => {
      root.render(
        <WorktreeOwnerBadge guestSession={session} onFreeze={onFreeze} onRevoke={onRevoke} />,
      );
    });

    const wrapper = container.querySelector<HTMLElement>('[data-worktree-owner-badge="true"]');
    expect(wrapper?.dataset.worktreeOwnerStatus).toBe("frozen");
    expect(wrapper?.textContent).toContain("Frozen · @alice");
    expect(container.querySelector("[data-worktree-owner-freeze]")).toBeNull();
    expect(container.querySelector("[data-worktree-owner-revoke]")).not.toBeNull();
  });

  it("renders Revoked status with neither Freeze nor Revoke buttons", async () => {
    const session = makeGuestSession({ status: "revoked" });

    await act(async () => {
      root.render(
        <WorktreeOwnerBadge guestSession={session} onFreeze={vi.fn()} onRevoke={vi.fn()} />,
      );
    });

    const wrapper = container.querySelector<HTMLElement>('[data-worktree-owner-badge="true"]');
    expect(wrapper?.dataset.worktreeOwnerStatus).toBe("revoked");
    expect(wrapper?.textContent).toContain("Revoked · @alice");
    expect(container.querySelector("[data-worktree-owner-freeze]")).toBeNull();
    expect(container.querySelector("[data-worktree-owner-revoke]")).toBeNull();
  });
});
