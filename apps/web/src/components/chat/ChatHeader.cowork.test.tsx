// @vitest-environment jsdom
import { EnvironmentId, ThreadId, type CoworkGuestSession } from "@t3tools/contracts";
import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => {
  let phase: "connecting" | "connected" = "connecting";
  const listeners = new Set<() => void>();
  return {
    getPhase: () => phase,
    setPhase: (next: "connecting" | "connected") => {
      phase = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listGuestSessions: vi.fn(),
    freezeGuestSession: vi.fn(),
    revokeGuestSession: vi.fn(),
  };
});

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: () => {
    const phase = useSyncExternalStore(mockState.subscribe, mockState.getPhase, mockState.getPhase);
    return { connection: { phase } };
  },
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => vi.fn(),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: () => "system",
}));
vi.mock("~/hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: () => ({ openMenu: vi.fn(), closeMenu: vi.fn() }),
}));
vi.mock("~/lib/coworkPrefs", () => ({
  coworkListGuestSessionsCommand: "cowork:list-guest-sessions",
  coworkFreezeGuestSessionCommand: "cowork:freeze-guest-session",
  coworkRevokeGuestSessionCommand: "cowork:revoke-guest-session",
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "cowork:list-guest-sessions") return mockState.listGuestSessions;
    if (command === "cowork:freeze-guest-session") return mockState.freezeGuestSession;
    return mockState.revokeGuestSession;
  },
}));
vi.mock("../LocalComputeBar", () => ({
  LocalComputeBar: () => null,
}));
vi.mock("../ProjectFavicon", () => ({
  ProjectFavicon: () => null,
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({
    render,
    children,
  }: {
    render?: React.ReactNode;
    children?: React.ReactNode;
  }) => render ?? children ?? null,
  TooltipPopup: () => null,
}));

import { ChatHeader } from "./ChatHeader";

const envId = EnvironmentId.make("env-chat-header-test");
const threadId = ThreadId.make("thread-cowork-1");

function makeSession(overrides: Partial<CoworkGuestSession> = {}): CoworkGuestSession {
  return {
    sessionId: "sess_alice_1",
    projectCwd: "/workspace/alstead",
    projectName: "Alstead",
    ownerKind: "coworker",
    ownerHandle: "@alice",
    delegatedByHandle: "@alice",
    agentId: "agent-alice",
    agentDisplayName: "Alice's Agent",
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("ChatHeader guest worktree cold-load & revoked persistence (P1-9b)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockState.setPhase("connecting");
    mockState.listGuestSessions.mockReset();
    mockState.freezeGuestSession.mockReset();
    mockState.revokeGuestSession.mockReset();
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

  it("waits until connected before listing guest sessions and shows Freeze/Revoke on cold load", async () => {
    const activeSession = makeSession({ status: "active" });
    mockState.listGuestSessions.mockResolvedValue({
      _tag: "Success",
      value: [activeSession],
    });

    const element = (
      <ChatHeader
        activeThreadEnvironmentId={envId}
        activeThreadId={threadId}
        activeThreadTitle="Fix auth"
        isServerThread={true}
        activeProject={null}
        parentThreadLink={null}
        onOpenThread={vi.fn()}
        trailingControls="row"
        onNewThreadInProject={vi.fn()}
        activeBranch="cowork/alice/fix-auth"
      />
    );

    await act(async () => {
      root.render(element);
      await flushMicrotasks();
    });

    // While connecting, do not fire premature failing RPC.
    expect(mockState.listGuestSessions).not.toHaveBeenCalled();
    expect(container.querySelector("[data-worktree-owner-freeze]")).toBeNull();

    // Transition to connected -> automatically loads session with includeRevoked: true.
    await act(async () => {
      mockState.setPhase("connected");
      await flushMicrotasks();
    });

    expect(mockState.listGuestSessions).toHaveBeenCalledWith({
      environmentId: envId,
      input: { includeRevoked: true },
    });
    expect(container.querySelector('[data-worktree-owner-freeze="sess_alice_1"]')).not.toBeNull();
    expect(container.querySelector('[data-worktree-owner-revoke="sess_alice_1"]')).not.toBeNull();
  });

  it("keeps a reopened revoked guest thread marked Revoked instead of reverting to active L3", async () => {
    const revokedSession = makeSession({
      sessionId: "sess_alice_revoked",
      status: "revoked",
      updatedAt: "2026-12-13T12:00:00.000Z",
    });
    mockState.setPhase("connected");
    mockState.listGuestSessions.mockResolvedValue({
      _tag: "Success",
      value: [revokedSession],
    });

    await act(async () => {
      root.render(
        <ChatHeader
          activeThreadEnvironmentId={envId}
          activeThreadId={threadId}
          activeThreadTitle="Fix auth"
          isServerThread={true}
          activeProject={null}
          parentThreadLink={null}
          onOpenThread={vi.fn()}
          trailingControls="row"
          onNewThreadInProject={vi.fn()}
          activeBranch="cowork/alice/fix-auth"
        />,
      );
      await flushMicrotasks();
    });

    const badge = container.querySelector('[data-worktree-owner-badge="true"]');
    expect(badge?.getAttribute("data-worktree-owner-status")).toBe("revoked");
    expect(badge?.textContent).toContain("Revoked · @alice");
    expect(container.querySelector("[data-worktree-owner-freeze]")).toBeNull();
    expect(container.querySelector("[data-worktree-owner-revoke]")).toBeNull();
  });
});
