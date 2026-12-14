import type { CoworkGuestSession } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { resolveRenameCommit, selectMatchingGuestSession } from "./ChatHeader";

function makeGuestSession(overrides: Partial<CoworkGuestSession> = {}): CoworkGuestSession {
  return {
    sessionId: "sess_1",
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

describe("resolveRenameCommit", () => {
  it("commits a trimmed changed title", () => {
    expect(resolveRenameCommit({ title: "  New title ", originalTitle: "Old" })).toEqual({
      action: "commit",
      title: "New title",
    });
  });

  it("rejects empty and whitespace-only titles", () => {
    expect(resolveRenameCommit({ title: "   ", originalTitle: "Old" })).toEqual({
      action: "reject-empty",
    });
  });

  it("no-ops when the trimmed title is unchanged", () => {
    expect(resolveRenameCommit({ title: " Old ", originalTitle: "Old" })).toEqual({
      action: "noop",
    });
  });
});

describe("selectMatchingGuestSession (P1-9b)", () => {
  it("returns a revoked session when it is the newest session for the branch", () => {
    const revoked = makeGuestSession({
      sessionId: "sess_revoked",
      status: "revoked",
      updatedAt: "2026-12-13T11:00:00.000Z",
    });
    expect(selectMatchingGuestSession([revoked], "cowork/alice/fix-auth")).toEqual(revoked);
  });

  it("picks the newest session matching branchName across active and revoked entries", () => {
    const olderRevoked = makeGuestSession({
      sessionId: "sess_old",
      status: "revoked",
      createdAt: "2026-12-13T09:00:00.000Z",
      updatedAt: "2026-12-13T09:30:00.000Z",
    });
    const newerActive = makeGuestSession({
      sessionId: "sess_new",
      status: "active",
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:05:00.000Z",
    });
    const otherBranch = makeGuestSession({
      sessionId: "sess_other",
      branchName: "cowork/bob/other",
      updatedAt: "2026-12-13T12:00:00.000Z",
    });

    expect(
      selectMatchingGuestSession([olderRevoked, otherBranch, newerActive], "cowork/alice/fix-auth"),
    ).toEqual(newerActive);
    expect(selectMatchingGuestSession([otherBranch], "cowork/alice/fix-auth")).toBeNull();
  });
});
