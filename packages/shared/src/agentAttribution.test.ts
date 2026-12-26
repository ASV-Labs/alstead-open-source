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

  it("scrubs entire multiline PEM private key blocks without leaking body lines", () => {
    const pemHeader = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
    const pemFooter = ["-----END", "PRIVATE", "KEY-----"].join(" ");
    const raw = [
      "Before key block.",
      pemHeader,
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQD1234567890",
      "secondBase64LineOfPrivateKeyMaterial+abc/def=9876543210",
      pemFooter,
      "After key block.",
    ].join("\n");

    const scrubbed = scrubCoworkOutput(raw);

    expect(scrubbed.redactionsApplied).toBe(4);
    expect(scrubbed.matchedRuleIds).toContain("secret.private-key");
    expect(scrubbed.text).toContain("Before key block.");
    expect(scrubbed.text).toContain("After key block.");
    expect(scrubbed.text).not.toContain(pemHeader);
    expect(scrubbed.text).not.toContain("MIIEvQIBADAN");
    expect(scrubbed.text).not.toContain("secondBase64Line");
    expect(scrubbed.text).not.toContain(pemFooter);
  });

  it("does not over-redact lines following a single-line BEGIN/END PEM marker", () => {
    const marker = "-----BEGIN PRIVATE KEY-----...-----END PRIVATE KEY-----";
    const raw = [marker, "Safe follow-up explanation."].join("\n");

    const scrubbed = scrubCoworkOutput(raw);

    expect(scrubbed.redactionsApplied).toBe(1);
    expect(scrubbed.text).not.toContain("BEGIN PRIVATE KEY");
    expect(scrubbed.text).toContain("Safe follow-up explanation.");
  });

  it("scrubs opaque bearer tokens, credential assignments, and hyphen/underscore token bodies", () => {
    const opaqueBearer = "opaque_9xK2mP7qL4vR8wN1zB6c";
    const assignedSecret = ["K9m2P7", "qL4vR8", "wN1zB6", "cT3yH5"].join("");
    const ghToken = ["ghp", "Ab12_Cd34-Ef56_Gh78-Ij90_Kl12-Mn34_Op56"].join("_");
    const ghoToken = ["gho", "Qr12-St34_Uv56-Wx78_Yz90"].join("_");
    const ghsToken = ["ghs", "1234_abcd-5678_efgh-9012"].join("_");
    const skToken = ["sk", "AbCd_1234-EfGh_5678-IjKl_9012"].join("-");

    const raw = [
      "Safe header docs: pass Authorization: Bearer <token>.",
      `Authorization: Bearer ${opaqueBearer}`,
      `password = "${assignedSecret}"`,
      `api_key: ${assignedSecret}`,
      "password: string",
      `secret = "${"x".repeat(16)}"`,
      `token1=${ghToken}`,
      `token2=${ghoToken}`,
      `token3=${ghsToken}`,
      `token4=${skToken}`,
    ].join("\n");

    const scrubbed = scrubCoworkOutput(raw);

    expect(scrubbed.text).toContain("Authorization: Bearer <token>.");
    expect(scrubbed.text).toContain("password: string");
    expect(scrubbed.text).not.toContain(opaqueBearer);
    expect(scrubbed.text).not.toContain(assignedSecret);
    expect(scrubbed.text).not.toContain(ghToken);
    expect(scrubbed.text).not.toContain(ghoToken);
    expect(scrubbed.text).not.toContain(ghsToken);
    expect(scrubbed.text).not.toContain(skToken);
    expect(scrubbed.redactionsApplied).toBe(7);
    expect(scrubbed.matchedRuleIds).toContain("secret.bearer-token");
    expect(scrubbed.matchedRuleIds).toContain("secret.credential-assignment");
    expect(scrubbed.matchedRuleIds).toContain("secret.github-token");
    expect(scrubbed.matchedRuleIds).toContain("secret.openai-api-key");
  });
});
