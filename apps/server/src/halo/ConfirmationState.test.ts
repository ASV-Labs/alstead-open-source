import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ConfirmationState, GRANT_TTL_MS } from "./ConfirmationState.ts";

describe("ConfirmationState", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces GRANT_NEVER_APPS for password vaults, terminals, and security-admin apps", () => {
    let now = 10_000;
    const state = new ConfirmationState({ now: () => now });

    const forbidden = [
      "1Password",
      "Bitwarden",
      "Passwords",
      "KeePassXC",
      "Authy",
      "Keychain Access",
      "Terminal",
      "iTerm2",
      "Ghostty",
      "SecurityAgent",
      "System Settings",
      "com.apple.Terminal",
      "com.apple.Passwords",
      "com.1password.1password",
    ];
    for (const app of forbidden) {
      expect(
        state.issueGrant({ app, actionClass: "click" }),
        `${app} must not grant`,
      ).toBeUndefined();
      expect(state.granted(app, "click")).toBe(false);
    }

    // Grantable custom app works and expires cleanly after GRANT_TTL_MS
    const grant = state.issueGrant({ app: "CustomCRM", actionClass: "click" });
    expect(grant).toBeDefined();
    expect(state.granted("CustomCRM", "click")).toBe(true);
    expect(state.activeGrants).toHaveLength(1);

    now += GRANT_TTL_MS + 1;
    expect(state.granted("CustomCRM", "click")).toBe(false);
    expect(state.activeGrants).toHaveLength(0);
  });

  it("handles interactive approval resolution, conversation grants, revocation, and TTL expiry", async () => {
    vi.useFakeTimers();
    let now = 50_000;
    const state = new ConfirmationState({ now: () => now, approvalTtlMs: 2_000 });

    // 1. Allow with grantForConversation on a grantable app
    const req1 = state.requestApproval({
      toolName: "halo_click",
      actionKind: "click",
      summary: "click Button in CustomCRM",
      reason: "hands-off app",
      guardCode: "policy-confirm",
      app: "CustomCRM",
      grantable: { app: "CustomCRM", actionClass: "click" },
    });
    expect(req1.approval.grantable).toEqual({ app: "CustomCRM", actionClass: "click" });
    const res1 = state.resolveApproval(req1.approval.id, "allow", true);
    expect(res1.resolved).toBe(true);
    expect(res1.grant).toBeDefined();
    await expect(req1.promise).resolves.toMatchObject({ outcome: "allow" });
    expect(state.granted("CustomCRM", "click")).toBe(true);
    expect(state.revokeGrant("all")).toBe(true);
    expect(state.granted("CustomCRM", "click")).toBe(false);

    // 2. Stripped grantable for GRANT_NEVER_APPS (1Password / Terminal)
    const reqVault = state.requestApproval({
      toolName: "halo_click",
      actionKind: "click",
      summary: "click in 1Password",
      reason: "vault",
      guardCode: "policy-confirm",
      app: "1Password",
      grantable: { app: "1Password", actionClass: "click" },
    });
    expect(reqVault.approval.grantable).toBeNull();
    state.resolveApproval(reqVault.approval.id, "deny");
    await expect(reqVault.promise).resolves.toEqual({ outcome: "deny" });

    // 3. TTL expiry via fake timer
    const reqExp = state.requestApproval({
      toolName: "halo_click",
      actionKind: "click",
      summary: "click Delete",
      reason: "delete",
      guardCode: "effect-delete",
    });
    now += 2_001;
    await vi.advanceTimersByTimeAsync(2_001);
    await expect(reqExp.promise).resolves.toEqual({ outcome: "expired" });
    expect(state.listPendingApprovals()).toHaveLength(0);
  });

  it("cancels interactive approvals on AbortSignal and cancelAllApprovals", async () => {
    const state = new ConfirmationState();
    const ac = new AbortController();

    const reqAbort = state.requestApproval({
      toolName: "halo_type",
      actionKind: "type",
      summary: "type command",
      reason: "terminal",
      guardCode: "consequential-key",
      signal: ac.signal,
    });
    ac.abort();
    await expect(reqAbort.promise).resolves.toEqual({ outcome: "cancelled", reason: "aborted" });

    const reqKill = state.requestApproval({
      toolName: "halo_click",
      actionKind: "click",
      summary: "click Pay",
      reason: "pay",
      guardCode: "effect-pay",
    });
    const killed = state.cancelAllApprovals("emergency_kill");
    expect(killed.count).toBe(1);
    expect(killed.ids).toEqual([reqKill.approval.id]);
    await expect(reqKill.promise).resolves.toEqual({
      outcome: "cancelled",
      reason: "emergency_kill",
    });
  });

  it("supports one-shot ask/arm/consume with aim tolerance and target fingerprinting", () => {
    let now = 1_000;
    const state = new ConfirmationState({ now: () => now, ttlMs: 5_000 });
    const judgedInput = ConfirmationState.judged({ coordinate: [100, 200] }, "Safari", ["Delete"], {
      x: 80,
      y: 185,
      w: 60,
      h: 30,
    });

    state.ask("Delete item", "click", judgedInput);
    expect(state.arm()).toBeDefined();

    // Within 40px aim tolerance succeeds and consumes
    const nearInput = ConfirmationState.judged({ coordinate: [115, 210] }, "Safari", ["Delete"], {
      x: 80,
      y: 185,
      w: 60,
      h: 30,
    });
    expect(state.consume("click", nearInput)).toBe(true);
    // One-shot: second consume returns false
    expect(state.consume("click", nearInput)).toBe(false);
  });
});
