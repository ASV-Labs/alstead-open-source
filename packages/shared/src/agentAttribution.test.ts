import { describe, expect, it } from "vite-plus/test";

import {
  appendAgentCommitTrailers,
  formatAgentCommitTrailers,
  formatGuestWorktreeBranch,
  formatGuestWorktreeRelPath,
  isGuestWorktreeBranch,
  parseAgentCommitTrailers,
  parseGuestBranchOwner,
  scrubCoworkOutput,
} from "./agentAttribution.ts";

describe("agentAttribution", () => {
  it("formats and idempotently appends multi-agent Git trailers", () => {
    const attribution = {
      agents: [
        {
          agentId: "billing-concierge",
          provider: "claude",
          model: "claude-sonnet-4.6",
          ownerHandle: "bob",
        },
        {
          agentId: "local-codex",
          provider: "codex",
          model: "gpt-5.3-codex",
          ownerHandle: "@Alice",
        },
      ],
      operatorHandle: "@alice",
      delegatedByHandle: "bob",
      accessTier: "L3" as const,
      sessionId: "thr_01abc",
    };

    const trailers = formatAgentCommitTrailers(attribution);
    expect(trailers).toEqual([
      "Co-Authored-By: Alstead Agent (claude-sonnet-4.6) <agent+claude@alstead.local>",
      "Alstead-Agent: billing-concierge@bob [claude-sonnet-4.6]",
      "Co-Authored-By: Alstead Agent (gpt-5.3-codex) <agent+codex@alstead.local>",
      "Alstead-Agent: local-codex@alice [gpt-5.3-codex]",
      "Alstead-Operator: @alice",
      "Alstead-Delegated-By: @bob",
      "Alstead-Access-Tier: L3",
      "Alstead-Session: thr_01abc",
    ]);

    const once = appendAgentCommitTrailers("fix(billing): handle v2 webhook", attribution);
    const twice = appendAgentCommitTrailers(once, attribution);
    expect(twice).toBe(once);

    const parsed = parseAgentCommitTrailers(once);
    expect(parsed.agents).toEqual([
      "billing-concierge@bob [claude-sonnet-4.6]",
      "local-codex@alice [gpt-5.3-codex]",
    ]);
    expect(parsed.operatorHandle).toBe("@alice");
    expect(parsed.delegatedByHandle).toBe("@bob");
    expect(parsed.accessTier).toBe("L3");
    expect(parsed.sessionId).toBe("thr_01abc");
  });

  it("sanitizes guest worktree paths and branch names against traversal", () => {
    expect(formatGuestWorktreeBranch("../../Alice Smith!!", "../Fix Webhook")).toBe(
      "cowork/alice-smith/fix-webhook",
    );
    expect(formatGuestWorktreeRelPath("../../Alice", "Fix/Auth")).toBe(
      ".alstead/guest-worktrees/alice/fix-auth",
    );
    expect(isGuestWorktreeBranch("cowork/alice/fix-webhook")).toBe(true);
    expect(parseGuestBranchOwner("cowork/alice/fix-webhook")).toBe("@alice");
    expect(parseGuestBranchOwner("main")).toBeNull();
  });

  it("scrubs secrets, home paths, and custom watchlist terms from outbound coworker replies", () => {
    const fakeKey = ["sk", "ant", "api03", `${"Ab12".repeat(4)}${"Cd34".repeat(4)}`].join("-");
    const raw = [
      "The webhook handler validates X-Webhook-Signature in src/billing/webhook.ts:42.",
      `ANTHROPIC_API_KEY=${fakeKey}`,
      "Local debug file is at /Users/bob/private/notes.md",
      "ProjectFalcon internal launch date is Tuesday.",
    ].join("\n");

    const scrubbed = scrubCoworkOutput(raw, {
      includeBuiltInDictionary: true,
      customKeywords: ["ProjectFalcon"],
    });

    expect(scrubbed.redactionsApplied).toBe(3);
    expect(scrubbed.text).toContain("src/billing/webhook.ts:42");
    expect(scrubbed.text).not.toContain(fakeKey);
    expect(scrubbed.text).not.toContain("/Users/bob/private");
    expect(scrubbed.text).not.toContain("ProjectFalcon");
    expect(scrubbed.text).toContain("[redacted-by-alstead-security]");
  });

  it("unconditionally scrubs private LAN and Tailscale IPv4 addresses from outbound coworker replies", () => {
    const raw = [
      "The public docs live at https://docs.example.com.",
      "Staging Mac Studio is at http://192.168.1.42:11434/v1.",
      "Tailscale peer is 100.88.12.34 for internal sync.",
      "Internal VPC db is 10.20.30.40:5432.",
    ].join("\n");

    const scrubbed = scrubCoworkOutput(raw);

    expect(scrubbed.redactionsApplied).toBe(3);
    expect(scrubbed.matchedRuleIds).toContain("hygiene.private-network-ip");
    expect(scrubbed.text).toContain("https://docs.example.com");
    expect(scrubbed.text).not.toContain("192.168.1.42");
    expect(scrubbed.text).not.toContain("100.88.12.34");
    expect(scrubbed.text).not.toContain("10.20.30.40");
  });
});
