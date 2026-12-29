/**
 * Enforced Agent Git Attribution, Guest Worktree Naming, and Outbound Co-Work Scrubber.
 *
 * Pure deterministic utilities shared across Alstead Workshop server, web UI, and CLI:
 * - Standardized Git commit trailers (`Co-Authored-By`, `Alstead-Agent`, `Alstead-Operator`,
 *   `Alstead-Delegated-By`, `Alstead-Access-Tier`, `Alstead-Session`) supporting multi-agent turns.
 * - Safe, traversal-proof guest worktree paths (`.alstead/guest-worktrees/<owner>/<slug>`)
 *   and branch names (`cowork/<owner>/<slug>`).
 * - Mandatory outbound reply redaction powered by Alstead's deterministic `scanFileContent` engine.
 *
 * @module agentAttribution
 */
import { looksLikePlaceholderSecret, scanFileContent, shannonEntropy } from "./securityScan.ts";

export type CoworkAccessTierCode = "L0" | "L1" | "L2" | "L3" | "L4";

export interface AgentCommitContributor {
  readonly agentId: string;
  readonly displayName?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly ownerHandle?: string | undefined;
}

export interface AgentCommitAttributionInput {
  readonly agents: ReadonlyArray<AgentCommitContributor>;
  readonly operatorHandle?: string | undefined;
  readonly delegatedByHandle?: string | undefined;
  readonly accessTier?: CoworkAccessTierCode | undefined;
  readonly sessionId?: string | undefined;
}

export interface ParsedAgentCommitTrailers {
  readonly coAuthors: ReadonlyArray<string>;
  readonly agents: ReadonlyArray<string>;
  readonly operatorHandle: string | null;
  readonly delegatedByHandle: string | null;
  readonly accessTier: CoworkAccessTierCode | null;
  readonly sessionId: string | null;
}

export interface ScrubbedCoworkOutput {
  readonly text: string;
  readonly redactionsApplied: number;
  readonly matchedRuleIds: ReadonlyArray<string>;
}

function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, 180);
}

export function normalizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
  return cleaned || "unknown";
}

export function normalizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "session";
}

export function formatGuestWorktreeBranch(ownerHandle: string, slug: string): string {
  return `cowork/${normalizeHandle(ownerHandle)}/${normalizeSlug(slug)}`;
}

export function formatGuestWorktreeRelPath(ownerHandle: string, slug: string): string {
  return `.alstead/guest-worktrees/${normalizeHandle(ownerHandle)}/${normalizeSlug(slug)}`;
}

export function isGuestWorktreeBranch(branchName: string): boolean {
  return branchName.startsWith("cowork/");
}

export function parseGuestBranchOwner(branchName: string): string | null {
  if (!isGuestWorktreeBranch(branchName)) return null;
  const parts = branchName.split("/");
  const owner = parts[1]?.trim();
  return owner ? `@${normalizeHandle(owner)}` : null;
}

export function formatAgentCommitTrailers(
  attribution: AgentCommitAttributionInput,
): ReadonlyArray<string> {
  const trailers: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (line: string) => {
    if (!seen.has(line)) {
      seen.add(line);
      trailers.push(line);
    }
  };

  for (const agent of attribution.agents) {
    const cleanId = sanitizeHeaderValue(agent.agentId);
    if (!cleanId) continue;

    const label = sanitizeHeaderValue(
      agent.displayName ??
        (agent.model ? `Alstead Agent (${agent.model})` : `Alstead Agent (${cleanId})`),
    );
    const emailSlug = normalizeSlug(agent.provider ?? cleanId);
    pushUnique(`Co-Authored-By: ${label} <agent+${emailSlug}@alstead.local>`);

    const ownerSuffix = agent.ownerHandle ? `@${normalizeHandle(agent.ownerHandle)}` : "";
    const modelSuffix = agent.model ? ` [${sanitizeHeaderValue(agent.model)}]` : "";
    pushUnique(`Alstead-Agent: ${cleanId}${ownerSuffix}${modelSuffix}`);
  }

  if (attribution.operatorHandle?.trim()) {
    pushUnique(`Alstead-Operator: @${normalizeHandle(attribution.operatorHandle)}`);
  }
  if (attribution.delegatedByHandle?.trim()) {
    pushUnique(`Alstead-Delegated-By: @${normalizeHandle(attribution.delegatedByHandle)}`);
  }
  if (attribution.accessTier) {
    pushUnique(`Alstead-Access-Tier: ${attribution.accessTier}`);
  }
  if (attribution.sessionId?.trim()) {
    pushUnique(`Alstead-Session: ${sanitizeHeaderValue(attribution.sessionId)}`);
  }

  return trailers;
}

/**
 * Idempotently appends standardized Alstead agent attribution trailers to a commit message.
 */
export function appendAgentCommitTrailers(
  commitMessage: string,
  attribution: AgentCommitAttributionInput,
): string {
  const trailers = formatAgentCommitTrailers(attribution);
  if (trailers.length === 0) return commitMessage;

  const trimmed = commitMessage.trimEnd();
  const existingLines = new Set(trimmed.split(/\r?\n/).map((line) => line.trim()));
  const missing = trailers.filter((line) => !existingLines.has(line));
  if (missing.length === 0) return trimmed;

  const hasExistingTrailerBlock =
    /\n\n(?:[A-Za-z0-9-]+:\s.+)(?:\n[A-Za-z0-9-]+:\s.+)*$/.test(trimmed) ||
    /^(?:[A-Za-z0-9-]+:\s.+)$/.test(trimmed.split(/\r?\n/).at(-1) ?? "");

  const separator = hasExistingTrailerBlock ? "\n" : "\n\n";
  return `${trimmed}${separator}${missing.join("\n")}`;
}

export function parseAgentCommitTrailers(commitMessage: string): ParsedAgentCommitTrailers {
  const coAuthors: string[] = [];
  const agents: string[] = [];
  let operatorHandle: string | null = null;
  let delegatedByHandle: string | null = null;
  let accessTier: CoworkAccessTierCode | null = null;
  let sessionId: string | null = null;

  for (const rawLine of commitMessage.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Co-Authored-By:")) {
      const value = line.slice("Co-Authored-By:".length).trim();
      if (value) coAuthors.push(value);
    } else if (line.startsWith("Alstead-Agent:")) {
      const value = line.slice("Alstead-Agent:".length).trim();
      if (value) agents.push(value);
    } else if (line.startsWith("Alstead-Operator:")) {
      const value = line.slice("Alstead-Operator:".length).trim();
      if (value) operatorHandle = value;
    } else if (line.startsWith("Alstead-Delegated-By:")) {
      const value = line.slice("Alstead-Delegated-By:".length).trim();
      if (value) delegatedByHandle = value;
    } else if (line.startsWith("Alstead-Access-Tier:")) {
      const value = line.slice("Alstead-Access-Tier:".length).trim();
      if (value === "L0" || value === "L1" || value === "L2" || value === "L3" || value === "L4") {
        accessTier = value;
      }
    } else if (line.startsWith("Alstead-Session:")) {
      const value = line.slice("Alstead-Session:".length).trim();
      if (value) sessionId = value;
    }
  }

  return {
    coAuthors,
    agents,
    operatorHandle,
    delegatedByHandle,
    accessTier,
    sessionId,
  };
}

const PEM_PRIVATE_KEY_BEGIN_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const PEM_PRIVATE_KEY_END_RE = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const BEARER_TOKEN_RE = /\bAuthorization\s*[:=]\s*["']?Bearer\s+([^\s"'`,;]+)/i;
const CREDENTIAL_ASSIGNMENT_RE =
  /(?:^|[\s,{;"'`])(?:password|passwd|pwd|secret|client_secret|api_?key|access_?token|auth_?token|private_?key)["']?\s*[:=]\s*(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([^\s"'`,;}\])]{8,}))/gi;
const GITHUB_TOKEN_EXTENDED_RE =
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{20,}\b|\bgithub_pat_[A-Za-z0-9_-]{22,}\b/;
const SK_TOKEN_EXTENDED_RE = /\bsk-(?!ant-|or-v1-|live_|test_)[A-Za-z0-9_-]{24,}\b/;
const SAFE_VALUE_PREFIX_RE =
  /^(?:process\.env\.|os\.environ|env\.|config\.|settings\.|req\.|ctx\.|input\.|props\.|this\.)/;

function isPlaceholderLikeValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (/^<[^>]+>$/.test(trimmed) || /^\$[A-Z_][A-Z0-9_]*$/i.test(trimmed)) return true;
  if (SAFE_VALUE_PREFIX_RE.test(trimmed)) return true;
  return looksLikePlaceholderSecret(trimmed);
}

function hasCredentialAssignmentSecret(line: string): boolean {
  CREDENTIAL_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREDENTIAL_ASSIGNMENT_RE.exec(line)) !== null) {
    const quotedValue = match[1] ?? match[2];
    const unquotedValue = match[3];
    const value = quotedValue ?? unquotedValue;
    if (!value || isPlaceholderLikeValue(value)) continue;
    if (quotedValue !== undefined) {
      if (shannonEntropy(quotedValue) >= 2.5 || quotedValue.length >= 16) {
        return true;
      }
      continue;
    }
    if (value.includes("(")) continue;
    if (/^[a-z_]+$/.test(value) && shannonEntropy(value) < 3.2) continue;
    if (shannonEntropy(value) >= 2.8) {
      return true;
    }
  }
  return false;
}

/**
 * Mandatory outbound scrubber for Co-Work replies.
 *
 * Runs Alstead's deterministic `scanFileContent` detector (secrets + built-in Confidential
 * Hygiene Dictionary + optional owner custom watchlist) plus multiline PEM, bearer-token,
 * credential-assignment, and extended token-body checks, replacing any flagged line with
 * `[redacted-by-alstead-security]`.
 */
export function scrubCoworkOutput(
  text: string,
  options?: {
    readonly includeBuiltInDictionary?: boolean | undefined;
    readonly customKeywords?: ReadonlyArray<string> | undefined;
  },
): ScrubbedCoworkOutput {
  if (!text) {
    return { text: "", redactionsApplied: 0, matchedRuleIds: [] };
  }

  const findings = scanFileContent("cowork-reply.out", text, {
    includeBuiltInDictionary: options?.includeBuiltInDictionary ?? true,
    customKeywords: options?.customKeywords ?? [],
    isOutboundScrubber: true,
  });

  const flaggedLines = new Set<number>();
  const matchedRuleIds = new Set<string>();
  for (const finding of findings) {
    if (
      finding.category === "secret" ||
      finding.category === "confidential-term" ||
      finding.category === "agent-security"
    ) {
      if (finding.line > 0) {
        flaggedLines.add(finding.line);
      }
      matchedRuleIds.add(finding.ruleId);
    }
  }

  const lines = text.split(/\r?\n/);
  let inPemBlock = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;

    if (PEM_PRIVATE_KEY_BEGIN_RE.test(line)) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.private-key");
      if (!PEM_PRIVATE_KEY_END_RE.test(line)) {
        inPemBlock = true;
      }
      continue;
    }

    if (inPemBlock) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.private-key");
      if (PEM_PRIVATE_KEY_END_RE.test(line)) {
        inPemBlock = false;
      }
      continue;
    }

    const bearerMatch = BEARER_TOKEN_RE.exec(line);
    const bearerToken = bearerMatch?.[1]?.replace(/[.)]+$/, "");
    if (bearerToken && bearerToken.length >= 8 && !isPlaceholderLikeValue(bearerToken)) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.bearer-token");
    }

    if (hasCredentialAssignmentSecret(line)) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.credential-assignment");
    }

    const ghMatch = GITHUB_TOKEN_EXTENDED_RE.exec(line);
    if (ghMatch?.[0] && !isPlaceholderLikeValue(ghMatch[0])) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.github-token");
    }

    const skMatch = SK_TOKEN_EXTENDED_RE.exec(line);
    if (skMatch?.[0] && !isPlaceholderLikeValue(skMatch[0])) {
      flaggedLines.add(lineNumber);
      matchedRuleIds.add("secret.openai-api-key");
    }
  }

  if (flaggedLines.size === 0) {
    return { text, redactionsApplied: 0, matchedRuleIds: [] };
  }

  const redactedLines = lines.map((line, index) =>
    flaggedLines.has(index + 1) ? "[redacted-by-alstead-security]" : line,
  );

  return {
    text: redactedLines.join("\n"),
    redactionsApplied: flaggedLines.size,
    matchedRuleIds: [...matchedRuleIds],
  };
}
