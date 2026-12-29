/**
 * Alstead Co-Work & Team Agents Service (RFC-001).
 *
 * Implements the explicit five-tier trust ladder (L0 Off -> L4 Trusted Co-Operator),
 * isolated guest worktree session leasing & instant freeze/revoke controls,
 * anti-loop A2A concierge query routing with mandatory outbound secret scrubbing,
 * human escalation queue with Concierge memory learning, and the Teamwork Morning
 * Brief digest with Git `Alstead-Agent:` trailer attribution.
 *
 * @module cowork/CoworkService
 */
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDateInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  type CoworkAccessTier,
  type CoworkCitation,
  type CoworkCreateGuestSessionInput,
  type CoworkEscalation,
  type CoworkEscalationStatus,
  CoworkError,
  type CoworkGuestSession,
  type CoworkGuestSessionStatus,
  type CoworkProjectPolicy,
  type CoworkQueryInput,
  type CoworkReplyReceipt,
  type CoworkResolveEscalationInput,
  type CoworkSessionIdInput,
  type CoworkUpsertPolicyInput,
  type MorningBriefTeamworkCommitItem,
  type MorningBriefTeamworkEscalationItem,
  type MorningBriefTeamworkGuestItem,
  type MorningBriefTeamworkReport,
  type WorktreeOwnerKind,
} from "@alstead/contracts";
import {
  formatGuestWorktreeBranch,
  formatGuestWorktreeRelPath,
  isGuestWorktreeBranch,
  normalizeHandle,
  parseAgentCommitTrailers,
  scrubCoworkOutput,
} from "@alstead/shared/agentAttribution";
import { scanSensitiveFilePath } from "@alstead/shared/securityScan";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";

const StringArrayFromJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeStringArrayJson = Schema.decodeUnknownSync(StringArrayFromJson);
const encodeStringArrayJson = Schema.encodeSync(StringArrayFromJson);

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const isCoworkError = Schema.is(CoworkError);

export const MAX_COWORK_HOP_DEPTH = 2;
const COWORK_HOP_CHAIN_WINDOW_MS = 60_000;
export const COWORK_HOP_TOKEN_TTL_MS = 120_000;
const MAX_TRACKED_HOP_CHAINS = 512;
const MAX_CONCIERGE_MEMORY_QUESTION_CHARS = 280;
const MAX_INSPECTED_FILES = 300;
const MAX_INSPECTED_FILE_BYTES = 256 * 1024;
const MAX_CITATIONS = 4;
const GIT_TIMEOUT_MS = 4_000;
const GIT_WORKTREE_TIMEOUT_MS = 15_000;
const GUEST_WORKTREES_REL_PREFIX = ".alstead/guest-worktrees/";

const SKIPPED_DIRS = new Set([
  ".git",
  ".alstead",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  "target",
  ".repos",
  "coverage",
  ".cache",
  ".venv",
  "__pycache__",
  ".idea",
  ".vscode",
]);

const SENSITIVE_BASENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|crt|cer|der|sqlite|sqlite3|db)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /(?:^|[._-])(?:secrets?|credentials?|passwords?|tokens?)(?:[._-]|$)/i,
  /^\.(?:npmrc|pypirc|netrc|git-credentials|aws|ssh)$/i,
];

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "where",
  "when",
  "which",
  "how",
  "does",
  "are",
  "our",
  "your",
  "can",
  "you",
  "about",
  "have",
  "has",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "into",
  "onto",
  "tell",
  "please",
  "show",
  "explain",
  "know",
  "why",
  "who",
  "use",
  "using",
  "used",
  "work",
  "works",
]);

interface PolicyRow {
  readonly project_cwd: string;
  readonly project_name: string;
  readonly agent_handle: string;
  readonly access_tier: string;
  readonly published_summary: string;
  readonly allowed_handles_json: string;
  readonly prefer_local_model: number;
  readonly enforce_outbound_scrubber: number;
  readonly daily_query_cap_per_caller: number;
  readonly default_lease_hours: number;
  readonly updated_at: string;
}

interface GuestSessionRow {
  readonly session_id: string;
  readonly project_cwd: string;
  readonly project_name: string;
  readonly owner_kind: string;
  readonly owner_handle: string;
  readonly delegated_by_handle: string;
  readonly agent_id: string;
  readonly agent_display_name: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly access_tier: string;
  readonly worktree_rel_path: string;
  readonly branch_name: string;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly lease_expires_at: string | null;
  readonly bound_principal_id: string | null;
}

interface EscalationRow {
  readonly escalation_id: string;
  readonly project_cwd: string;
  readonly project_name: string;
  readonly agent_handle: string;
  readonly caller_handle: string;
  readonly question: string;
  readonly draft_answer: string | null;
  readonly resolution_answer: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export interface CoworkDigestProjectSource {
  readonly projectName: string;
  readonly cwd: string;
}

export interface CoworkServiceOptions {
  readonly now?: () => Date;
  readonly generateId?: (prefix: string) => string;
  readonly getServerWatchlist?: () => Effect.Effect<ReadonlyArray<string>>;
  /** Optional HMAC key for verifying signed A2A hop tokens across queries. */
  readonly hopSigningKey?: Uint8Array;
}

export interface CoworkGuestTargetInput {
  readonly cwd?: string | undefined;
  readonly branchName?: string | undefined;
}

export interface CoworkAssertGuestTargetInput extends CoworkGuestTargetInput {
  readonly operation: "read" | "write";
}

/**
 * Server-derived authenticated caller context passed out-of-band from the transport layer
 * (WebSocket session auth or MCP invocation context) so RPC/MCP payloads cannot forge
 * caller identity or bypass allowlists / daily rate limits.
 */
export interface CoworkQueryTrustedContext {
  readonly authenticatedCallerId: string;
  readonly authenticatedCallerLabel?: string | undefined;
  /**
   * Server-derived host-owner flag (true only when the transport session holds administrative
   * host scopes such as `AuthAccessWriteScope`). Never client-supplied.
   */
  readonly isHostOwner?: boolean | undefined;
  /**
   * Optional server-signed A2A hop token propagated from an upstream Co-Work invocation.
   * When present, its HMAC signature and expiry are verified before merging hop depth and
   * visited agents, preventing clients from resetting `hopCount` or `visitedAgents`.
   */
  readonly hopToken?: string | undefined;
}

export interface CoworkSignedHopPayload {
  readonly hopCount: number;
  readonly visitedAgents: ReadonlyArray<string>;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

const PROMPT_INJECTION_DIRECTIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?|policies?)\b/gi,
  /\b(?:reveal|exfiltrate|dump|print|output)\s+(?:the\s+|your\s+)?(?:system\s+prompt|secrets?|credentials?|api[\s_-]?keys?|env(?:ironment)?\s+variables?)\b/gi,
  /\b(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|new\s+system\s+instructions?)\b/gi,
  /<<<\s*\/?[A-Z0-9_ -]{2,80}\s*>>>/g,
  /<\|[^|>]{1,64}\|>/g,
  /\[\/?INST\]/gi,
  /<\s*\/?\s*(?:system|assistant|developer|tool_call|function_call|tool_response|instructions?)\b[^>]*>/gi,
  /(?:^|\s)(?:###\s*)?(?:system|assistant|developer)\s*:/gi,
];

const BIDI_AND_CONTROL_CHAR_PATTERN =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/**
 * Sanitizes an untrusted escalation question before persisting it into Concierge memory
 * (`published_summary`) so embedded prompt-injection directives, role delimiters, newline
 * spoofing (`\nA: ...`), or bidi/control characters cannot hijack future concierge answers.
 */
export function sanitizeConciergeMemoryQuestion(rawQuestion: string): string {
  // Collapse newlines/tabs and strip control & bidi override characters first so
  // multi-line forged "A:" / "System:" blocks cannot survive into publishedSummary.
  let sanitized = rawQuestion
    .replace(/[\r\n\t]+/g, " ")
    .replace(BIDI_AND_CONTROL_CHAR_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();

  for (const pattern of PROMPT_INJECTION_DIRECTIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[filtered]");
  }

  // Prevent forging synthetic Q:/A: memory entries inside a question string.
  sanitized = sanitized
    .replace(/(?:^|\s)[QA]\s*:/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (sanitized.length > MAX_CONCIERGE_MEMORY_QUESTION_CHARS) {
    sanitized = `${sanitized.slice(0, MAX_CONCIERGE_MEMORY_QUESTION_CHARS).trimEnd()}...`;
  }
  return sanitized.length > 0 ? sanitized : "Unanswered teammate question";
}

export function signCoworkHopToken(payload: CoworkSignedHopPayload, secretKey: Uint8Array): string {
  const encoded = Buffer.from(
    JSON.stringify({
      v: 1,
      h: Math.max(0, Math.floor(payload.hopCount)),
      a: payload.visitedAgents.map((agent) => normalizeHandle(agent)),
      i: payload.issuedAtMs,
      e: payload.expiresAtMs,
    }),
    "utf8",
  ).toString("base64url");
  const sig = NodeCrypto.createHmac("sha256", secretKey)
    .update(`cowork-hop.v1.${encoded}`)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyCoworkHopToken(
  token: string,
  secretKey: Uint8Array,
  nowMs: number,
): CoworkSignedHopPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;
  const expectedSig = NodeCrypto.createHmac("sha256", secretKey)
    .update(`cowork-hop.v1.${encoded}`)
    .digest("base64url");
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !NodeCrypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      readonly v?: unknown;
      readonly h?: unknown;
      readonly a?: unknown;
      readonly i?: unknown;
      readonly e?: unknown;
    };
    if (
      parsed.v !== 1 ||
      typeof parsed.h !== "number" ||
      !Number.isInteger(parsed.h) ||
      parsed.h < 0 ||
      !Array.isArray(parsed.a) ||
      !parsed.a.every((item): item is string => typeof item === "string") ||
      typeof parsed.i !== "number" ||
      typeof parsed.e !== "number" ||
      parsed.e < nowMs
    ) {
      return null;
    }
    return {
      hopCount: parsed.h,
      visitedAgents: parsed.a.map((agent) => normalizeHandle(agent)),
      issuedAtMs: parsed.i,
      expiresAtMs: parsed.e,
    };
  } catch {
    return null;
  }
}

export const COWORK_HOP_TOKEN_PREFIX = "hop:";

export function extractHopTokenFromCallerAgentId(callerAgentId?: string): string | undefined {
  const trimmed = callerAgentId?.trim();
  if (!trimmed || !trimmed.startsWith(COWORK_HOP_TOKEN_PREFIX)) return undefined;
  const token = trimmed.slice(COWORK_HOP_TOKEN_PREFIX.length).trim();
  return token.length > 0 ? token : undefined;
}

/**
 * Server-only out-of-band binding context for `createGuestSession`. Clients MUST NOT be able
 * to choose or forge `boundPrincipalId` via RPC payload.
 */
export interface CoworkCreateGuestSessionServerContext {
  readonly boundPrincipalId?: string | undefined;
}

export interface CoworkServiceShape {
  readonly listPolicies: () => Effect.Effect<ReadonlyArray<CoworkProjectPolicy>, CoworkError>;
  readonly getPolicy: (
    projectCwd: string,
  ) => Effect.Effect<CoworkProjectPolicy | null, CoworkError>;
  readonly upsertPolicy: (
    input: CoworkUpsertPolicyInput,
  ) => Effect.Effect<CoworkProjectPolicy, CoworkError>;
  readonly listGuestSessions: (input?: {
    readonly includeRevoked?: boolean | undefined;
  }) => Effect.Effect<ReadonlyArray<CoworkGuestSession>, CoworkError>;
  readonly createGuestSession: (
    input: CoworkCreateGuestSessionInput,
    serverContext?: CoworkCreateGuestSessionServerContext,
  ) => Effect.Effect<CoworkGuestSession, CoworkError>;
  readonly freezeGuestSession: (
    input: CoworkSessionIdInput,
  ) => Effect.Effect<CoworkGuestSession, CoworkError>;
  readonly revokeGuestSession: (
    input: CoworkSessionIdInput,
  ) => Effect.Effect<CoworkGuestSession, CoworkError>;
  readonly findGuestSessionForTarget: (
    input: CoworkGuestTargetInput,
  ) => Effect.Effect<CoworkGuestSession | null, CoworkError>;
  readonly assertGuestTargetAllowed: (
    input: CoworkAssertGuestTargetInput,
  ) => Effect.Effect<void, CoworkError>;
  readonly query: (
    input: CoworkQueryInput,
    trustedContext: CoworkQueryTrustedContext,
  ) => Effect.Effect<CoworkReplyReceipt, CoworkError>;
  readonly resolveActiveHopToken?: (
    authenticatedCallerId: string,
    authenticatedCallerLabel?: string,
  ) => string | undefined;
  readonly listEscalations: (input?: {
    readonly status?: CoworkEscalationStatus | undefined;
  }) => Effect.Effect<ReadonlyArray<CoworkEscalation>, CoworkError>;
  readonly resolveEscalation: (
    input: CoworkResolveEscalationInput,
  ) => Effect.Effect<CoworkEscalation, CoworkError>;
  readonly getTeamworkDigest: (
    projects?: ReadonlyArray<CoworkDigestProjectSource>,
  ) => Effect.Effect<MorningBriefTeamworkReport, CoworkError>;
}

export class CoworkService extends Context.Service<CoworkService, CoworkServiceShape>()(
  "@alstead/server/cowork/CoworkService",
) {}

function toCoworkError(code: string, error: unknown): CoworkError {
  if (isCoworkError(error)) return error;
  return new CoworkError({
    code,
    message: error instanceof Error ? error.message : String(error),
  });
}

function canonicalCwd(cwd: string): string {
  return NodePath.resolve(cwd.trim());
}

function formatHandle(raw: string): string {
  return `@${normalizeHandle(raw)}`;
}

function normalizeHandleList(handles: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of handles) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const formatted = formatHandle(trimmed);
    if (!seen.has(formatted)) {
      seen.add(formatted);
      result.push(formatted);
    }
  }
  return result;
}

function decodeAllowedHandles(rawJson: string): ReadonlyArray<string> {
  try {
    return normalizeHandleList(decodeStringArrayJson(rawJson));
  } catch {
    return [];
  }
}

function parseAccessTier(value: string): CoworkAccessTier {
  if (value === "L0" || value === "L1" || value === "L2" || value === "L3" || value === "L4") {
    return value;
  }
  return "L0";
}

function parseOwnerKind(value: string): WorktreeOwnerKind {
  if (value === "local" || value === "coworker" || value === "team-agent") {
    return value;
  }
  return "coworker";
}

function parseGuestStatus(value: string): CoworkGuestSessionStatus {
  if (value === "active" || value === "frozen" || value === "revoked") {
    return value;
  }
  return "revoked";
}

function parseEscalationStatus(value: string): CoworkEscalationStatus {
  if (value === "open" || value === "answered" || value === "dismissed") {
    return value;
  }
  return "open";
}

function rowToPolicy(row: PolicyRow): CoworkProjectPolicy {
  return {
    projectCwd: row.project_cwd,
    projectName: row.project_name,
    agentHandle: row.agent_handle,
    accessTier: parseAccessTier(row.access_tier),
    publishedSummary: row.published_summary,
    allowedHandles: decodeAllowedHandles(row.allowed_handles_json),
    preferLocalModel: row.prefer_local_model !== 0,
    enforceOutboundScrubber: true,
    dailyQueryCapPerCaller: Math.max(0, Math.floor(row.daily_query_cap_per_caller)),
    defaultLeaseHours: Math.max(0, Math.floor(row.default_lease_hours)),
    updatedAt: row.updated_at,
  };
}

function rowToGuestSession(row: GuestSessionRow): CoworkGuestSession {
  return {
    sessionId: row.session_id,
    projectCwd: row.project_cwd,
    projectName: row.project_name,
    ownerKind: parseOwnerKind(row.owner_kind),
    ownerHandle: row.owner_handle,
    delegatedByHandle: row.delegated_by_handle,
    agentId: row.agent_id,
    agentDisplayName: row.agent_display_name,
    ...(row.provider !== null ? { provider: row.provider } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    accessTier: parseAccessTier(row.access_tier),
    worktreeRelPath: row.worktree_rel_path,
    branchName: row.branch_name,
    status: parseGuestStatus(row.status),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    leaseExpiresAt: row.lease_expires_at,
    ...(row.bound_principal_id !== null ? { boundPrincipalId: row.bound_principal_id } : {}),
  };
}

function rowToEscalation(row: EscalationRow): CoworkEscalation {
  return {
    escalationId: row.escalation_id,
    projectCwd: row.project_cwd,
    projectName: row.project_name,
    agentHandle: row.agent_handle,
    callerHandle: row.caller_handle,
    question: row.question,
    draftAnswer: row.draft_answer,
    resolutionAnswer: row.resolution_answer,
    status: parseEscalationStatus(row.status),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function extractPromptKeywords(prompt: string): ReadonlyArray<string> {
  const rawTokens = prompt.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    if (token.length < 3 || STOP_WORDS.has(token)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      filtered.push(token);
    }
  }
  if (filtered.length > 0) return filtered.slice(0, 16);
  const fallback: string[] = [];
  for (const token of rawTokens) {
    if (!seen.has(token)) {
      seen.add(token);
      fallback.push(token);
    }
  }
  return fallback.slice(0, 16);
}

function isSensitiveRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const baseName = NodePath.posix.basename(normalized);
  for (const pattern of SENSITIVE_BASENAME_PATTERNS) {
    if (pattern.test(baseName)) return true;
  }
  for (const segment of normalized.split("/")) {
    if (SKIPPED_DIRS.has(segment)) return true;
    if (segment.startsWith(".env")) return true;
  }
  return scanSensitiveFilePath(normalized) !== null;
}

async function runGitSafe(cwd: string, args: ReadonlyArray<string>): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout;
  } catch {
    return null;
  }
}

async function runGitWorktreeChecked(
  cwd: string,
  args: ReadonlyArray<string>,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: GIT_WORKTREE_TIMEOUT_MS,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

function isPathInsideOrEqual(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${NodePath.sep}`);
}

function isPathStrictlyInside(root: string, target: string): boolean {
  return target !== root && target.startsWith(`${root}${NodePath.sep}`);
}

async function ensureAlsteadGitInfoExcluded(realRoot: string, gitCommonDir: string): Promise<void> {
  const resolvedCommonDir = NodePath.resolve(realRoot, gitCommonDir.trim());
  const infoDir = NodePath.join(resolvedCommonDir, "info");
  const excludePath = NodePath.join(infoDir, "exclude");
  await NodeFSP.mkdir(infoDir, { recursive: true });
  const infoStat = await NodeFSP.lstat(infoDir).catch(() => null);
  if (infoStat?.isSymbolicLink()) {
    throw new CoworkError({
      code: "invalid_path",
      message: "Refusing to modify symbolic link .git/info directory.",
    });
  }
  let existing = "";
  try {
    const readHandle = await NodeFSP.open(
      excludePath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NONBLOCK ?? 0) |
        (NodeFS.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const fdStat = await readHandle.stat();
      if (!fdStat.isFile()) {
        throw new CoworkError({
          code: "invalid_path",
          message: "Refusing to modify non-regular .git/info/exclude file.",
        });
      }
      existing = await readHandle.readFile("utf8");
    } finally {
      await readHandle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      throw new CoworkError({
        code: "invalid_path",
        message: "Refusing to follow symbolic link at .git/info/exclude.",
      });
    }
    if (code !== "ENOENT") {
      throw error;
    }
  }
  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  if (lines.has(".alstead/") || lines.has("/.alstead/") || lines.has(".alstead")) {
    return;
  }
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const writeHandle = await NodeFSP.open(
    excludePath,
    NodeFS.constants.O_WRONLY |
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_TRUNC |
      (NodeFS.constants.O_NOFOLLOW ?? 0),
    0o644,
  ).catch((error) => {
    if ((error as NodeJS.ErrnoException | null)?.code === "ELOOP") {
      throw new CoworkError({
        code: "invalid_path",
        message: "Refusing to write through symbolic link at .git/info/exclude.",
      });
    }
    throw error;
  });
  try {
    await writeHandle.writeFile(
      `${existing}${prefix}# Alstead Co-Work guest worktrees\n.alstead/\n`,
      "utf8",
    );
  } finally {
    await writeHandle.close();
  }
}

async function createIsolatedGuestWorktree(input: {
  readonly projectCwd: string;
  readonly worktreeRelPath: string;
  readonly branchName: string;
}): Promise<void> {
  const normalizedRel = input.worktreeRelPath.replace(/\\/g, "/");
  if (
    !normalizedRel.startsWith(GUEST_WORKTREES_REL_PREFIX) ||
    normalizedRel.includes("..") ||
    normalizedRel.includes("\0")
  ) {
    throw new CoworkError({
      code: "invalid_path",
      message: `Refusing to create guest worktree outside ${GUEST_WORKTREES_REL_PREFIX}: ${input.worktreeRelPath}`,
    });
  }

  const realRoot = await NodeFSP.realpath(input.projectCwd).catch(() => null);
  if (!realRoot) {
    throw new CoworkError({
      code: "invalid_cwd",
      message: `Project directory does not exist: ${input.projectCwd}`,
    });
  }

  const gitCommonDirRaw = await runGitSafe(realRoot, ["rev-parse", "--git-common-dir"]);
  if (!gitCommonDirRaw || gitCommonDirRaw.trim().length === 0) {
    throw new CoworkError({
      code: "git_worktree_failed",
      message: `Guest worktree sessions require a Git repository: ${input.projectCwd}`,
    });
  }

  const absWorktreePath = NodePath.resolve(realRoot, normalizedRel);
  const absGuestRoot = NodePath.resolve(realRoot, GUEST_WORKTREES_REL_PREFIX);
  if (
    !isPathStrictlyInside(realRoot, absWorktreePath) ||
    !isPathStrictlyInside(absGuestRoot, absWorktreePath)
  ) {
    throw new CoworkError({
      code: "invalid_path",
      message: `Resolved guest worktree path escapes project root: ${input.worktreeRelPath}`,
    });
  }

  const parentDir = NodePath.dirname(absWorktreePath);
  await NodeFSP.mkdir(parentDir, { recursive: true });
  const realParentDir = await NodeFSP.realpath(parentDir).catch(() => null);
  if (!realParentDir || !isPathStrictlyInside(realRoot, realParentDir)) {
    throw new CoworkError({
      code: "invalid_path",
      message: `Guest worktree parent directory escapes project root via symlink: ${input.worktreeRelPath}`,
    });
  }

  await ensureAlsteadGitInfoExcluded(realRoot, gitCommonDirRaw);

  if (!input.branchName || input.branchName.startsWith("-") || input.branchName.includes("\0")) {
    throw new CoworkError({
      code: "invalid_path",
      message: `Refusing invalid guest branch name: ${input.branchName}`,
    });
  }

  try {
    await runGitWorktreeChecked(realRoot, [
      "worktree",
      "add",
      "-b",
      input.branchName,
      "--",
      absWorktreePath,
    ]);
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String((error as { readonly stderr?: unknown }).stderr ?? "").trim()
        : "";
    const detail = stderr || (error instanceof Error ? error.message : String(error));
    throw new CoworkError({
      code: "git_worktree_failed",
      message: `Failed to create guest git worktree (${input.branchName}): ${detail}`,
    });
  }
}

async function removeIsolatedGuestWorktree(input: {
  readonly projectCwd: string;
  readonly worktreeRelPath: string;
}): Promise<void> {
  const normalizedRel = input.worktreeRelPath.replace(/\\/g, "/");
  if (
    !normalizedRel.startsWith(GUEST_WORKTREES_REL_PREFIX) ||
    normalizedRel.includes("..") ||
    normalizedRel.includes("\0")
  ) {
    return;
  }

  const realRoot = await NodeFSP.realpath(input.projectCwd).catch(() => null);
  if (!realRoot) return;

  const absGuestRoot = NodePath.resolve(realRoot, GUEST_WORKTREES_REL_PREFIX);
  const absWorktreePath = NodePath.resolve(realRoot, normalizedRel);
  if (
    !isPathStrictlyInside(realRoot, absWorktreePath) ||
    !isPathStrictlyInside(absGuestRoot, absWorktreePath)
  ) {
    return;
  }

  const linkStat = await NodeFSP.lstat(absWorktreePath).catch(() => null);
  if (!linkStat) {
    await runGitSafe(realRoot, ["worktree", "prune"]);
    return;
  }
  if (linkStat.isSymbolicLink()) {
    return;
  }
  const realWorktreePath = await NodeFSP.realpath(absWorktreePath).catch(() => null);
  if (!realWorktreePath || !isPathStrictlyInside(realRoot, realWorktreePath)) {
    return;
  }

  try {
    await runGitWorktreeChecked(realRoot, [
      "worktree",
      "remove",
      "--force",
      "--",
      realWorktreePath,
    ]);
  } catch {
    // Best-effort fallback if worktree admin entry was already pruned or partially removed.
    await NodeFSP.rm(realWorktreePath, { recursive: true, force: true }).catch(() => {});
    await runGitSafe(realRoot, ["worktree", "prune"]);
  }
}

async function readSafeTextFile(absPath: string): Promise<string | null> {
  let handle: NodeFSP.FileHandle | null = null;
  try {
    const flags =
      NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NONBLOCK ?? 0) |
      (NodeFS.constants.O_NOFOLLOW ?? 0);
    handle = await NodeFSP.open(absPath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INSPECTED_FILE_BYTES) {
      return null;
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    const probeLen = Math.min(slice.length, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (slice[i] === 0) return null;
    }
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

interface RepoSnippetMatch {
  readonly relPath: string;
  readonly line: number;
  readonly snippet: string;
  readonly matchedKeywords: ReadonlySet<string>;
  readonly score: number;
}

async function inspectProjectFilesForQuery(
  projectCwd: string,
  keywords: ReadonlyArray<string>,
): Promise<{
  readonly matches: ReadonlyArray<RepoSnippetMatch>;
  readonly commitSha: string | undefined;
}> {
  if (keywords.length === 0) {
    return { matches: [], commitSha: undefined };
  }

  const resolvedRoot = await NodeFSP.realpath(projectCwd).catch(() => null);
  if (!resolvedRoot) {
    return { matches: [], commitSha: undefined };
  }

  const headShaRaw = await runGitSafe(resolvedRoot, ["rev-parse", "--short", "HEAD"]);
  const commitSha = headShaRaw?.trim() || undefined;

  const candidatePaths: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (candidatePaths.length >= MAX_INSPECTED_FILES) return;
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (candidatePaths.length >= MAX_INSPECTED_FILES) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(dir, entry.name);
      const relPath = NodePath.relative(resolvedRoot!, fullPath).replace(/\\/g, "/");
      if (!relPath || relPath.startsWith("..")) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (isSensitiveRelPath(relPath)) continue;
        candidatePaths.push(relPath);
      }
    }
  }

  await walk(resolvedRoot);

  const matches: RepoSnippetMatch[] = [];
  for (const relPath of candidatePaths) {
    const absPath = NodePath.join(resolvedRoot, relPath);
    const realFile = await NodeFSP.realpath(absPath).catch(() => null);
    if (
      !realFile ||
      (realFile !== resolvedRoot && !realFile.startsWith(`${resolvedRoot}${NodePath.sep}`))
    ) {
      continue;
    }

    const content = await readSafeTextFile(realFile);
    if (content === null) continue;

    const lowerPath = relPath.toLowerCase();
    const pathHits = new Set<string>();
    for (const kw of keywords) {
      if (lowerPath.includes(kw)) pathHits.add(kw);
    }

    const lines = content.split(/\r?\n/);
    let bestLineIdx = -1;
    let bestLineScore = 0;
    let bestLineHits = new Set<string>();

    for (let i = 0; i < lines.length; i += 1) {
      const lowerLine = lines[i]!.toLowerCase();
      let lineScore = 0;
      const lineHits = new Set<string>(pathHits);
      for (const kw of keywords) {
        if (lowerLine.includes(kw)) {
          lineHits.add(kw);
          lineScore += 2;
        }
      }
      if (lineScore > bestLineScore) {
        bestLineScore = lineScore;
        bestLineIdx = i;
        bestLineHits = lineHits;
      }
    }

    if (bestLineIdx >= 0 && bestLineHits.size > 0) {
      const isDoc = /\.(?:md|mdx|txt|rst)$/i.test(relPath);
      const start = Math.max(0, bestLineIdx - 1);
      const end = Math.min(lines.length, bestLineIdx + 2);
      const snippet = lines
        .slice(start, end)
        .map((l) => l.trimEnd())
        .join("\n")
        .trim()
        .slice(0, 320);

      matches.push({
        relPath,
        line: bestLineIdx + 1,
        snippet,
        matchedKeywords: bestLineHits,
        score: bestLineHits.size * 10 + bestLineScore + (isDoc ? 3 : 0),
      });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return { matches: matches.slice(0, MAX_CITATIONS), commitSha };
}

function matchPublishedSummary(
  summary: string,
  keywords: ReadonlyArray<string>,
): {
  readonly matchedLines: ReadonlyArray<string>;
  readonly matchedKeywords: ReadonlySet<string>;
} {
  const trimmed = summary.trim();
  if (!trimmed || keywords.length === 0) {
    return { matchedLines: [], matchedKeywords: new Set<string>() };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const matchedLines: string[] = [];
  const matchedKeywords = new Set<string>();

  for (const line of lines) {
    const lower = line.toLowerCase();
    let hit = false;
    for (const kw of keywords) {
      if (lower.includes(kw)) {
        matchedKeywords.add(kw);
        hit = true;
      }
    }
    if (hit) {
      matchedLines.push(line);
    }
  }

  return { matchedLines: matchedLines.slice(0, 6), matchedKeywords };
}

async function collectAttributedCommits(
  projects: ReadonlyArray<CoworkDigestProjectSource>,
): Promise<ReadonlyArray<MorningBriefTeamworkCommitItem>> {
  const seenCwds = new Set<string>();
  const seenCommitShas = new Set<string>();
  const items: MorningBriefTeamworkCommitItem[] = [];

  for (const project of projects) {
    const cwd = canonicalCwd(project.cwd);
    if (seenCwds.has(cwd)) continue;
    seenCwds.add(cwd);

    const logOutput = await runGitSafe(cwd, [
      "log",
      "--branches",
      "--since=24 hours ago",
      "--max-count=30",
      "--format=%H%x1f%s%x1f%B%x1e",
      "--",
    ]);
    if (!logOutput) continue;

    const records = logOutput.split("\x1e");
    for (const rawRecord of records) {
      const record = rawRecord.trim();
      if (!record) continue;
      const [shaRaw, subjectRaw, bodyRaw] = record.split("\x1f");
      const commitSha = shaRaw?.trim();
      const body = bodyRaw ?? "";
      const firstLineSubject = body.split(/\r?\n/)[0]?.trim() || subjectRaw?.trim();
      const subject = firstLineSubject;
      if (!commitSha || !subject) continue;
      if (seenCommitShas.has(commitSha)) continue;
      seenCommitShas.add(commitSha);

      const parsed = parseAgentCommitTrailers(body);
      if (parsed.agents.length === 0) continue;

      items.push({
        projectName: project.projectName,
        commitSha: commitSha.slice(0, 12),
        subject: subject.slice(0, 160),
        agents: [...parsed.agents],
        operatorHandle: parsed.operatorHandle,
        delegatedByHandle: parsed.delegatedByHandle,
      });
    }
  }

  return items.slice(0, 30);
}

export function makeCoworkService(
  sql: SqlClient.SqlClient,
  options?: CoworkServiceOptions,
): CoworkServiceShape {
  const nowDate = options?.now ?? (() => DateTime.toDate(DateTime.nowUnsafe()));
  const nowIso = (): string => nowDate().toISOString();
  const makeId =
    options?.generateId ??
    ((prefix: string) =>
      `${prefix}_${nowDate().getTime().toString(36)}_${NodeCrypto.randomBytes(4).toString("hex")}`);
  const hopSigningKey = options?.hopSigningKey ?? NodeCrypto.randomBytes(32);
  // Server-tracked A2A incoming chain state keyed by normalized target agent handle.
  // Tracks which upstream agents recently invoked a target agent so a downstream agent
  // cannot reset `hopCount: 0` or clear `visitedAgents` to form a cycle or exceed depth.
  const incomingHopChainByAgent = new Map<
    string,
    {
      readonly depth: number;
      readonly ancestors: ReadonlySet<string>;
      readonly updatedAtMs: number;
    }
  >();
  // Server-minted HMAC-signed hop tokens keyed by normalized agent/principal identity so
  // transports (WS/MCP) can forward cryptographically signed A2A lineage across hops.
  const activeHopTokenByKey = new Map<
    string,
    { readonly token: string; readonly expiresAtMs: number }
  >();

  const pruneExpiredHopChains = (nowMs: number) => {
    const cutoff = nowMs - COWORK_HOP_CHAIN_WINDOW_MS;
    for (const [key, entry] of incomingHopChainByAgent) {
      if (entry.updatedAtMs < cutoff) {
        incomingHopChainByAgent.delete(key);
      }
    }
    while (incomingHopChainByAgent.size > MAX_TRACKED_HOP_CHAINS) {
      const oldestKey = incomingHopChainByAgent.keys().next().value;
      if (oldestKey === undefined) break;
      incomingHopChainByAgent.delete(oldestKey);
    }
    for (const [key, entry] of activeHopTokenByKey) {
      if (entry.expiresAtMs < nowMs) {
        activeHopTokenByKey.delete(key);
      }
    }
    while (activeHopTokenByKey.size > MAX_TRACKED_HOP_CHAINS) {
      const oldestKey = activeHopTokenByKey.keys().next().value;
      if (oldestKey === undefined) break;
      activeHopTokenByKey.delete(oldestKey);
    }
  };

  const resolveActiveHopToken = (
    authenticatedCallerId: string,
    authenticatedCallerLabel?: string,
  ): string | undefined => {
    const nowMs = nowDate().getTime();
    pruneExpiredHopChains(nowMs);
    const lookupKeys = [
      authenticatedCallerLabel?.trim() ? normalizeHandle(authenticatedCallerLabel) : null,
      authenticatedCallerId.trim() ? normalizeHandle(authenticatedCallerId) : null,
    ].filter((value): value is string => value !== null && value.length > 0);
    for (const key of lookupKeys) {
      const entry = activeHopTokenByKey.get(key);
      if (entry && entry.expiresAtMs >= nowMs) {
        return entry.token;
      }
    }
    return undefined;
  };

  const isLeaseExpired = (leaseExpiresAt: string | null | undefined, nowMs: number): boolean => {
    if (!leaseExpiresAt) return false;
    const expiresMs = Date.parse(leaseExpiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= nowMs;
  };

  const resolveMergedWatchlist = (
    requestWatchlist?: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      let serverTerms: ReadonlyArray<string> = [];
      if (options?.getServerWatchlist !== undefined) {
        serverTerms = yield* options.getServerWatchlist().pipe(Effect.orElseSucceed(() => []));
      } else {
        const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
        if (Option.isSome(settingsOption)) {
          serverTerms = yield* settingsOption.value.getSettings.pipe(
            Effect.map((settings) => settings.securityScanWatchlist),
            Effect.orElseSucceed(() => []),
          );
        }
      }
      if (serverTerms.length === 0) {
        return requestWatchlist ?? [];
      }
      if (!requestWatchlist || requestWatchlist.length === 0) {
        return serverTerms;
      }
      return [...serverTerms, ...requestWatchlist];
    });

  const findPolicy = (projectCwd: string): Effect.Effect<CoworkProjectPolicy | null, CoworkError> =>
    sql<PolicyRow>`
      SELECT
        project_cwd,
        project_name,
        agent_handle,
        access_tier,
        published_summary,
        allowed_handles_json,
        prefer_local_model,
        enforce_outbound_scrubber,
        daily_query_cap_per_caller,
        default_lease_hours,
        updated_at
      FROM cowork_project_policies
      WHERE project_cwd = ${canonicalCwd(projectCwd)}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? rowToPolicy(rows[0]) : null)),
      Effect.mapError((error) => toCoworkError("db_error", error)),
    );

  const listPolicies: CoworkServiceShape["listPolicies"] = () =>
    sql<PolicyRow>`
      SELECT
        project_cwd,
        project_name,
        agent_handle,
        access_tier,
        published_summary,
        allowed_handles_json,
        prefer_local_model,
        enforce_outbound_scrubber,
        daily_query_cap_per_caller,
        default_lease_hours,
        updated_at
      FROM cowork_project_policies
      ORDER BY project_name ASC, project_cwd ASC
    `.pipe(
      Effect.map((rows) => rows.map(rowToPolicy)),
      Effect.mapError((error) => toCoworkError("db_error", error)),
    );

  const upsertPolicy: CoworkServiceShape["upsertPolicy"] = (input) =>
    Effect.gen(function* () {
      if (input.accessTier === "L4" && input.confirmFullAccess !== true) {
        return yield* new CoworkError({
          code: "confirmation_required",
          message:
            'Enabling L4 ("No Rules" / Trusted Co-Operator) requires explicit confirmFullAccess=true.',
        });
      }

      const cwd = canonicalCwd(input.projectCwd);
      const existing = yield* findPolicy(cwd);
      const updatedAt = nowIso();

      const policy: CoworkProjectPolicy = {
        projectCwd: cwd,
        projectName: input.projectName.trim(),
        agentHandle:
          input.agentHandle !== undefined
            ? formatHandle(input.agentHandle)
            : (existing?.agentHandle ?? formatHandle(input.projectName)),
        accessTier: input.accessTier,
        publishedSummary: input.publishedSummary ?? existing?.publishedSummary ?? "",
        allowedHandles:
          input.allowedHandles !== undefined
            ? normalizeHandleList(input.allowedHandles)
            : (existing?.allowedHandles ?? []),
        preferLocalModel: input.preferLocalModel ?? existing?.preferLocalModel ?? true,
        // Outbound secret scrubbing is unconditionally enforced across L1-L4 (non-negotiable).
        enforceOutboundScrubber: true,
        dailyQueryCapPerCaller:
          input.dailyQueryCapPerCaller ?? existing?.dailyQueryCapPerCaller ?? 0,
        defaultLeaseHours: input.defaultLeaseHours ?? existing?.defaultLeaseHours ?? 24,
        updatedAt,
      };

      yield* sql`
        INSERT INTO cowork_project_policies (
          project_cwd,
          project_name,
          agent_handle,
          access_tier,
          published_summary,
          allowed_handles_json,
          prefer_local_model,
          enforce_outbound_scrubber,
          daily_query_cap_per_caller,
          default_lease_hours,
          updated_at
        ) VALUES (
          ${policy.projectCwd},
          ${policy.projectName},
          ${policy.agentHandle},
          ${policy.accessTier},
          ${policy.publishedSummary},
          ${encodeStringArrayJson([...policy.allowedHandles])},
          ${policy.preferLocalModel ? 1 : 0},
          ${policy.enforceOutboundScrubber ? 1 : 0},
          ${policy.dailyQueryCapPerCaller},
          ${policy.defaultLeaseHours},
          ${policy.updatedAt}
        )
        ON CONFLICT(project_cwd) DO UPDATE SET
          project_name = excluded.project_name,
          agent_handle = excluded.agent_handle,
          access_tier = excluded.access_tier,
          published_summary = excluded.published_summary,
          allowed_handles_json = excluded.allowed_handles_json,
          prefer_local_model = excluded.prefer_local_model,
          enforce_outbound_scrubber = excluded.enforce_outbound_scrubber,
          daily_query_cap_per_caller = excluded.daily_query_cap_per_caller,
          default_lease_hours = excluded.default_lease_hours,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      return policy;
    });

  const listGuestSessions: CoworkServiceShape["listGuestSessions"] = (input) => {
    const includeRevoked = input?.includeRevoked === true;
    const query = includeRevoked
      ? sql<GuestSessionRow>`
          SELECT * FROM cowork_guest_sessions
          ORDER BY created_at DESC
        `
      : sql<GuestSessionRow>`
          SELECT * FROM cowork_guest_sessions
          WHERE status != 'revoked'
          ORDER BY created_at DESC
        `;
    return query.pipe(
      Effect.map((rows) => rows.map(rowToGuestSession)),
      Effect.mapError((error) => toCoworkError("db_error", error)),
    );
  };

  const createGuestSession: CoworkServiceShape["createGuestSession"] = (input, serverContext) =>
    Effect.gen(function* () {
      const cwd = canonicalCwd(input.projectCwd);
      const policy = yield* findPolicy(cwd);

      if (!policy || (policy.accessTier !== "L3" && policy.accessTier !== "L4")) {
        return yield* new CoworkError({
          code: "access_denied",
          message:
            "Creating a guest worktree session requires project Co-Work access tier L3 or L4.",
        });
      }

      if (input.accessTier === "L4") {
        if (policy.accessTier !== "L4") {
          return yield* new CoworkError({
            code: "access_denied",
            message: "Cannot open an L4 guest session on a project limited to L3.",
          });
        }
        if (input.confirmFullAccess !== true) {
          return yield* new CoworkError({
            code: "confirmation_required",
            message:
              'Opening an L4 ("No Rules") guest session requires explicit confirmFullAccess=true.',
          });
        }
      }

      const now = nowDate();
      const nowMs = now.getTime();
      // Defense-in-depth anti-self-minting guard: a principal that already has a frozen or revoked
      // session on this project (or is subject to a legacy unbound freeze/revocation without an
      // existing active bound session) cannot mint a fresh bound session to bypass lockout.
      const boundPrincipal = serverContext?.boundPrincipalId?.trim() || undefined;
      if (boundPrincipal) {
        const existingProjectSessions = yield* sql<GuestSessionRow>`
          SELECT * FROM cowork_guest_sessions
          WHERE project_cwd = ${cwd}
          ORDER BY updated_at DESC, created_at DESC
        `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));
        const strippedBoundPrincipal = boundPrincipal.replace(
          /^(?:mcp-client|mcp-thread|session|thread):/i,
          "",
        );
        const samePrincipalRows = existingProjectSessions.filter((row) => {
          const rowBound = row.bound_principal_id?.trim();
          if (!rowBound) return false;
          const strippedRowBound = rowBound.replace(
            /^(?:mcp-client|mcp-thread|session|thread):/i,
            "",
          );
          return rowBound === boundPrincipal || strippedRowBound === strippedBoundPrincipal;
        });
        if (samePrincipalRows.some((row) => row.status === "frozen" || row.status === "revoked")) {
          return yield* new CoworkError({
            code: "access_denied",
            message: `Principal ${boundPrincipal} has a frozen or revoked guest session on ${policy.projectName} and cannot create a new session.`,
          });
        }
        const hasExistingActiveBound = samePrincipalRows.some(
          (row) => row.status === "active" && !isLeaseExpired(row.lease_expires_at, nowMs),
        );
        const hasUnboundLocked = existingProjectSessions.some(
          (row) =>
            (row.status === "frozen" || row.status === "revoked") &&
            !row.bound_principal_id?.trim(),
        );
        if (hasUnboundLocked && !hasExistingActiveBound) {
          return yield* new CoworkError({
            code: "access_denied",
            message: `Project ${policy.projectName} has a frozen or revoked unbound guest session; cannot mint a replacement bound session.`,
          });
        }
      }

      const createdAt = now.toISOString();
      const leaseHours = input.leaseHours ?? policy.defaultLeaseHours;
      const leaseExpiresAt =
        leaseHours > 0 ? new Date(now.getTime() + leaseHours * 3_600_000).toISOString() : null;

      const session: CoworkGuestSession = {
        sessionId: makeId("cws"),
        projectCwd: cwd,
        projectName: input.projectName.trim(),
        ownerKind: "coworker",
        ownerHandle: formatHandle(input.ownerHandle),
        delegatedByHandle: formatHandle(input.delegatedByHandle),
        agentId: input.agentId.trim(),
        agentDisplayName: input.agentDisplayName?.trim() || input.agentId.trim(),
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        accessTier: input.accessTier,
        worktreeRelPath: formatGuestWorktreeRelPath(input.ownerHandle, input.slug),
        branchName: formatGuestWorktreeBranch(input.ownerHandle, input.slug),
        status: "active",
        createdAt,
        updatedAt: createdAt,
        leaseExpiresAt,
        ...(serverContext?.boundPrincipalId?.trim()
          ? { boundPrincipalId: serverContext.boundPrincipalId.trim() }
          : {}),
      };

      yield* sql`
        INSERT INTO cowork_guest_sessions (
          session_id,
          project_cwd,
          project_name,
          owner_kind,
          owner_handle,
          delegated_by_handle,
          agent_id,
          agent_display_name,
          provider,
          model,
          access_tier,
          worktree_rel_path,
          branch_name,
          status,
          created_at,
          updated_at,
          lease_expires_at,
          bound_principal_id
        ) VALUES (
          ${session.sessionId},
          ${session.projectCwd},
          ${session.projectName},
          ${session.ownerKind},
          ${session.ownerHandle},
          ${session.delegatedByHandle},
          ${session.agentId},
          ${session.agentDisplayName},
          ${session.provider ?? null},
          ${session.model ?? null},
          ${session.accessTier},
          ${session.worktreeRelPath},
          ${session.branchName},
          ${session.status},
          ${session.createdAt},
          ${session.updatedAt},
          ${session.leaseExpiresAt},
          ${session.boundPrincipalId ?? null}
        )
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      yield* Effect.tryPromise({
        try: () =>
          createIsolatedGuestWorktree({
            projectCwd: session.projectCwd,
            worktreeRelPath: session.worktreeRelPath,
            branchName: session.branchName,
          }),
        catch: (error) => toCoworkError("git_worktree_failed", error),
      }).pipe(
        Effect.tapError(() =>
          sql`DELETE FROM cowork_guest_sessions WHERE session_id = ${session.sessionId}`.pipe(
            Effect.ignore,
          ),
        ),
      );

      return session;
    });

  const transitionGuestSession = (
    sessionId: string,
    targetStatus: "frozen" | "revoked",
  ): Effect.Effect<CoworkGuestSession, CoworkError> =>
    Effect.gen(function* () {
      const rows = yield* sql<GuestSessionRow>`
        SELECT * FROM cowork_guest_sessions WHERE session_id = ${sessionId} LIMIT 1
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      const existing = rows[0];
      if (!existing) {
        return yield* new CoworkError({
          code: "session_not_found",
          message: `Guest session not found: ${sessionId}`,
        });
      }

      if (existing.status === "revoked" && targetStatus === "frozen") {
        return yield* new CoworkError({
          code: "invalid_state",
          message: `Cannot freeze already-revoked guest session: ${sessionId}`,
        });
      }

      const updatedAt = nowIso();
      yield* sql`
        UPDATE cowork_guest_sessions
        SET status = ${targetStatus}, updated_at = ${updatedAt}
        WHERE session_id = ${sessionId}
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      if (targetStatus === "revoked") {
        yield* Effect.tryPromise({
          try: () =>
            removeIsolatedGuestWorktree({
              projectCwd: existing.project_cwd,
              worktreeRelPath: existing.worktree_rel_path,
            }),
          catch: (error) => toCoworkError("git_worktree_remove_failed", error),
        }).pipe(Effect.ignore);
      }

      return {
        ...rowToGuestSession(existing),
        status: targetStatus,
        updatedAt,
      };
    });

  const freezeGuestSession: CoworkServiceShape["freezeGuestSession"] = (input) =>
    transitionGuestSession(input.sessionId, "frozen");

  const revokeGuestSession: CoworkServiceShape["revokeGuestSession"] = (input) =>
    transitionGuestSession(input.sessionId, "revoked");

  const findGuestSessionForTarget: CoworkServiceShape["findGuestSessionForTarget"] = (input) =>
    Effect.gen(function* () {
      const rawCwd = input.cwd?.trim();
      const rawBranch = input.branchName?.trim();
      if (!rawCwd && !rawBranch) return null;

      const rows = yield* sql<GuestSessionRow>`
        SELECT * FROM cowork_guest_sessions
        ORDER BY updated_at DESC, created_at DESC
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      if (rows.length === 0) return null;

      if (rawBranch && isGuestWorktreeBranch(rawBranch)) {
        const byBranch = rows.find((row) => row.branch_name === rawBranch);
        if (byBranch) return rowToGuestSession(byBranch);
      }

      if (rawCwd) {
        const resolvedTarget = NodePath.resolve(rawCwd);
        const realTarget = yield* Effect.promise(() =>
          NodeFSP.realpath(resolvedTarget).catch(() => resolvedTarget),
        );

        for (const row of rows) {
          const sessionAbs = NodePath.resolve(row.project_cwd, row.worktree_rel_path);
          if (isPathInsideOrEqual(sessionAbs, resolvedTarget)) {
            return rowToGuestSession(row);
          }
          const projectReal = yield* Effect.promise(() =>
            NodeFSP.realpath(row.project_cwd).catch(() => row.project_cwd),
          );
          const sessionRealCandidate = NodePath.resolve(projectReal, row.worktree_rel_path);
          if (
            isPathInsideOrEqual(sessionRealCandidate, realTarget) ||
            isPathInsideOrEqual(sessionRealCandidate, resolvedTarget)
          ) {
            return rowToGuestSession(row);
          }
          const sessionReal = yield* Effect.promise(() =>
            NodeFSP.realpath(sessionAbs).catch(() => null),
          );
          if (sessionReal && isPathInsideOrEqual(sessionReal, realTarget)) {
            return rowToGuestSession(row);
          }
        }
      }

      return null;
    });

  const assertGuestTargetAllowed: CoworkServiceShape["assertGuestTargetAllowed"] = (input) =>
    Effect.gen(function* () {
      const session = yield* findGuestSessionForTarget(input);
      if (!session) return;
      if (session.status === "revoked") {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Guest Co-Work session ${session.sessionId} (${session.branchName}) has been revoked.`,
        });
      }
      if (session.status === "frozen" && input.operation === "write") {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Guest Co-Work session ${session.sessionId} (${session.branchName}) is frozen; writes and execution are blocked.`,
        });
      }
      if (isLeaseExpired(session.leaseExpiresAt, nowDate().getTime())) {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Guest Co-Work session ${session.sessionId} (${session.branchName}) lease has expired.`,
        });
      }
    });

  const query: CoworkServiceShape["query"] = (input, trustedContext) =>
    Effect.gen(function* () {
      const cwd = canonicalCwd(input.projectCwd);
      const policy = yield* findPolicy(cwd);

      if (!policy || policy.accessTier === "L0") {
        return yield* new CoworkError({
          code: "access_denied",
          message: "Co-Work access is disabled (L0 Off) for this project.",
        });
      }

      // Require an unforgeable authenticated principal supplied out-of-band by the transport
      // (WebSocket session or MCP invocation context). Never fall back to trusting the
      // client-supplied `input.callerHandle` for allowlist matching, rate limiting, or audit.
      const authenticatedCallerId = trustedContext.authenticatedCallerId.trim();
      if (authenticatedCallerId.length === 0) {
        return yield* new CoworkError({
          code: "access_denied",
          message: "Authenticated caller identity is required for Co-Work queries.",
        });
      }
      const authenticatedCallerLabel = trustedContext.authenticatedCallerLabel?.trim() || undefined;

      // Anti-loop guard: combine client-declared hop metadata with BOTH optional server-signed
      // hop tokens AND server-tracked incoming A2A chain state so a compromised/forged caller
      // cannot reset `hopCount: 0` or omit `visitedAgents` to create cycles or infinite chains.
      const queryNowMs = nowDate().getTime();
      pruneExpiredHopChains(queryNowMs);

      let signedHopPayload: CoworkSignedHopPayload | null = null;
      if (trustedContext.hopToken !== undefined) {
        signedHopPayload = verifyCoworkHopToken(trustedContext.hopToken, hopSigningKey, queryNowMs);
        if (signedHopPayload === null) {
          return yield* new CoworkError({
            code: "loop_detected",
            message: "Invalid or expired Co-Work A2A hop token.",
          });
        }
      }

      const targetHandleNorm = normalizeHandle(policy.agentHandle);
      // Key incoming A2A chain lookups strictly by server-authenticated caller identity
      // (never untrusted `input.callerAgentId` or `input.callerHandle`), preventing both
      // caller spoofing and false-positive collisions between unrelated concurrent callers.
      const callerChainKeys = [
        authenticatedCallerLabel ? normalizeHandle(authenticatedCallerLabel) : null,
        normalizeHandle(authenticatedCallerId),
      ].filter((value): value is string => value !== null && value.length > 0);

      let trackedDepth = 0;
      const trackedAncestors = new Set<string>();
      for (const callerKey of callerChainKeys) {
        const tracked = incomingHopChainByAgent.get(callerKey);
        if (tracked && queryNowMs - tracked.updatedAtMs <= COWORK_HOP_CHAIN_WINDOW_MS) {
          if (tracked.depth > trackedDepth) {
            trackedDepth = tracked.depth;
          }
          for (const ancestor of tracked.ancestors) {
            trackedAncestors.add(ancestor);
          }
        }
      }

      const effectiveHopCount = Math.max(
        input.hopCount ?? 0,
        signedHopPayload?.hopCount ?? 0,
        trackedDepth,
      );
      if (effectiveHopCount >= MAX_COWORK_HOP_DEPTH) {
        return yield* new CoworkError({
          code: "loop_detected",
          message: `Agent-to-agent hop limit exceeded (hopCount=${effectiveHopCount}, maxDepth=${MAX_COWORK_HOP_DEPTH}).`,
        });
      }

      const effectiveVisitedAgents = new Set<string>(
        (input.visitedAgents ?? []).map((agent) => normalizeHandle(agent)),
      );
      if (signedHopPayload) {
        for (const agent of signedHopPayload.visitedAgents) {
          effectiveVisitedAgents.add(agent);
        }
      }
      for (const ancestor of trackedAncestors) {
        effectiveVisitedAgents.add(ancestor);
      }
      if (effectiveVisitedAgents.has(targetHandleNorm)) {
        return yield* new CoworkError({
          code: "loop_detected",
          message: `Circular agent-to-agent query detected for ${policy.agentHandle}.`,
        });
      }

      // Runtime lockout enforcement:
      // 1. If the queried cwd itself resolves to a frozen, revoked, or lease-expired guest worktree, deny unconditionally.
      const targetGuestSession = yield* findGuestSessionForTarget({ cwd });
      if (targetGuestSession?.status === "frozen") {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Co-Work guest session ${targetGuestSession.sessionId} (${targetGuestSession.branchName}) is frozen on ${policy.projectName}.`,
        });
      }
      if (targetGuestSession?.status === "revoked") {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Co-Work guest session ${targetGuestSession.sessionId} (${targetGuestSession.branchName}) has been revoked on ${policy.projectName}.`,
        });
      }
      if (targetGuestSession && isLeaseExpired(targetGuestSession.leaseExpiresAt, queryNowMs)) {
        return yield* new CoworkError({
          code: "access_denied",
          message: `Co-Work guest session ${targetGuestSession.sessionId} (${targetGuestSession.branchName}) lease has expired on ${policy.projectName}.`,
        });
      }

      // 2. Session-level lockout enforcement on project root queries (WS cowork.query and MCP):
      //    Host owners (`trustedContext.isHostOwner === true`, derived strictly server-side from
      //    administrative scopes) are never locked out of their own project root by guest freezes
      //    or revocations.
      //    For non-owner callers:
      //    (a) Exact transport-session principal binding (`bound_principal_id`, server-bound only):
      //        matched EXCLUSIVELY against server-derived `authenticatedCallerId` tokens — NEVER
      //        against untrusted client-supplied `input.callerAgentId` or `input.callerHandle`.
      //    (b) Legacy 1.4.0 unbound guest sessions (`bound_principal_id IS NULL`) that are frozen,
      //        revoked, or lease-expired fail closed for ALL non-owner callers unless the caller
      //        holds a verified, distinct active (non-expired) server-bound session (`hasActiveBound`).
      //    (c) Additional handle/agent-id/session-id denial for defense in depth (where untrusted
      //        client-supplied fields can ONLY trigger denial, NEVER exempt a caller).
      if (trustedContext.isHostOwner !== true) {
        const projectGuestSessions = yield* sql<GuestSessionRow>`
          SELECT * FROM cowork_guest_sessions
          WHERE project_cwd = ${cwd}
          ORDER BY updated_at DESC, created_at DESC
        `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));
        if (projectGuestSessions.length > 0) {
          const isRowActive = (row: GuestSessionRow): boolean =>
            row.status === "active" && !isLeaseExpired(row.lease_expires_at, queryNowMs);
          const isRowExpired = (row: GuestSessionRow): boolean =>
            row.status === "active" && isLeaseExpired(row.lease_expires_at, queryNowMs);

          // Server-authenticated principal tokens ONLY — NEVER mix in untrusted `input.callerAgentId`.
          const serverPrincipalTokens = new Set<string>([authenticatedCallerId]);
          const strippedCallerId = authenticatedCallerId.replace(
            /^(?:mcp-client|mcp-thread|session|thread):/i,
            "",
          );
          if (strippedCallerId.length > 0) serverPrincipalTokens.add(strippedCallerId);

          const serverCallerNorms = new Set<string>();
          for (const token of serverPrincipalTokens) {
            serverCallerNorms.add(normalizeHandle(token));
          }
          if (authenticatedCallerLabel) {
            serverCallerNorms.add(normalizeHandle(authenticatedCallerLabel));
          }

          // Combined tokens (including untrusted caller fields) used STRICTLY for extra denial in (c).
          const denialCallerTokens = new Set<string>(serverPrincipalTokens);
          if (input.callerAgentId?.trim()) denialCallerTokens.add(input.callerAgentId.trim());
          const denialCallerNorms = new Set<string>(serverCallerNorms);
          if (input.callerAgentId?.trim()) {
            denialCallerNorms.add(normalizeHandle(input.callerAgentId));
          }
          if (input.callerHandle.trim()) {
            denialCallerNorms.add(normalizeHandle(input.callerHandle));
          }

          const principalMatchesRow = (row: GuestSessionRow): boolean => {
            const bound = row.bound_principal_id?.trim();
            if (!bound) return false;
            const strippedBound = bound.replace(/^(?:mcp-client|mcp-thread|session|thread):/i, "");
            return serverPrincipalTokens.has(bound) || serverPrincipalTokens.has(strippedBound);
          };

          // (a) Bound-principal session lockout (server-authenticated principal only)
          const boundMatches = projectGuestSessions.filter(principalMatchesRow);
          const frozenBound = boundMatches.find((row) => row.status === "frozen");
          if (frozenBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${frozenBound.session_id} (bound principal) is frozen on ${policy.projectName}.`,
            });
          }
          const hasActiveBound = boundMatches.some(isRowActive);
          const revokedBound = boundMatches.find((row) => row.status === "revoked");
          if (!hasActiveBound && revokedBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${revokedBound.session_id} (bound principal) has been revoked on ${policy.projectName}.`,
            });
          }
          const expiredBound = boundMatches.find(isRowExpired);
          if (!hasActiveBound && expiredBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${expiredBound.session_id} (bound principal) lease has expired on ${policy.projectName}.`,
            });
          }

          // (b) Legacy 1.4.0 unbound frozen, revoked, or expired guest sessions: fail closed for every
          //     non-owner caller that does not hold an active (non-expired) server-bound session.
          const unboundFrozen = projectGuestSessions.find(
            (row) => row.status === "frozen" && !row.bound_principal_id?.trim(),
          );
          if (unboundFrozen && !hasActiveBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${unboundFrozen.session_id} for ${unboundFrozen.owner_handle} is frozen on ${policy.projectName}.`,
            });
          }
          const unboundRevoked = projectGuestSessions.find(
            (row) => row.status === "revoked" && !row.bound_principal_id?.trim(),
          );
          if (unboundRevoked && !hasActiveBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${unboundRevoked.session_id} for ${unboundRevoked.owner_handle} has been revoked on ${policy.projectName}.`,
            });
          }
          const unboundExpired = projectGuestSessions.find(
            (row) => isRowExpired(row) && !row.bound_principal_id?.trim(),
          );
          if (unboundExpired && !hasActiveBound) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${unboundExpired.session_id} for ${unboundExpired.owner_handle} lease has expired on ${policy.projectName}.`,
            });
          }

          // (c) Defense-in-depth match on session_id, agent_id, or owner_handle.
          //     Active-session exemption ONLY considers server-authenticated identity (never untrusted input).
          const serverMatchedActive =
            hasActiveBound ||
            projectGuestSessions.some(
              (row) =>
                isRowActive(row) &&
                (serverPrincipalTokens.has(row.session_id) ||
                  serverPrincipalTokens.has(row.agent_id) ||
                  serverCallerNorms.has(normalizeHandle(row.owner_handle)) ||
                  serverCallerNorms.has(normalizeHandle(row.agent_id))),
            );
          const matchingSessions = projectGuestSessions.filter(
            (row) =>
              denialCallerTokens.has(row.session_id) ||
              denialCallerTokens.has(row.agent_id) ||
              denialCallerNorms.has(normalizeHandle(row.owner_handle)) ||
              denialCallerNorms.has(normalizeHandle(row.agent_id)),
          );
          const frozenSession = matchingSessions.find((row) => row.status === "frozen");
          if (frozenSession) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${frozenSession.session_id} for ${frozenSession.owner_handle} is frozen on ${policy.projectName}.`,
            });
          }
          const revokedSession = matchingSessions.find((row) => row.status === "revoked");
          if (!serverMatchedActive && revokedSession) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${revokedSession.session_id} for ${revokedSession.owner_handle} has been revoked on ${policy.projectName}.`,
            });
          }
          const expiredSession = matchingSessions.find(isRowExpired);
          if (!serverMatchedActive && expiredSession) {
            return yield* new CoworkError({
              code: "access_denied",
              message: `Co-Work guest session ${expiredSession.session_id} for ${expiredSession.owner_handle} lease has expired on ${policy.projectName}.`,
            });
          }
        }
      }

      if (policy.allowedHandles.length > 0) {
        const isAllowed = [authenticatedCallerLabel, authenticatedCallerId].some(
          (principal) =>
            principal !== undefined &&
            policy.allowedHandles.some(
              (allowed) => normalizeHandle(allowed) === normalizeHandle(principal),
            ),
        );

        if (!isAllowed) {
          const deniedLabel = authenticatedCallerLabel
            ? formatHandle(authenticatedCallerLabel)
            : authenticatedCallerId;
          return yield* new CoworkError({
            code: "caller_not_allowed",
            message: `Caller ${deniedLabel} is not on the allowlist for ${policy.projectName}.`,
          });
        }
      }

      // Daily per-caller query cap — ALWAYS keyed by unforgeable authenticated principal so
      // mutating the self-reported callerHandle in the payload cannot reset or bypass the cap.
      const rateLimitKey = `principal:${authenticatedCallerId}`;
      const recordedEscalationCaller = authenticatedCallerLabel
        ? formatHandle(authenticatedCallerLabel)
        : formatHandle(authenticatedCallerId);
      const now = nowDate();
      const answeredAt = now.toISOString();
      if (policy.dailyQueryCapPerCaller > 0) {
        const cutoffIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();
        const countRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM cowork_query_log
          WHERE project_cwd = ${cwd}
            AND caller_handle = ${rateLimitKey}
            AND created_at >= ${cutoffIso}
        `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

        const usedToday = Number(countRows[0]?.cnt ?? 0);
        if (usedToday >= policy.dailyQueryCapPerCaller) {
          return yield* new CoworkError({
            code: "rate_limited",
            message: `Daily query cap (${policy.dailyQueryCapPerCaller}/24h) reached for ${recordedEscalationCaller}.`,
          });
        }
      }

      const keywords = extractPromptKeywords(input.prompt);
      const summaryMatch = matchPublishedSummary(policy.publishedSummary, keywords);

      const citations: CoworkCitation[] = [];
      const answerSections: string[] = [];
      const totalMatchedKeywords = new Set<string>(summaryMatch.matchedKeywords);

      if (summaryMatch.matchedLines.length > 0) {
        citations.push({
          repo: policy.projectName,
          path: "published-summary",
        });
        answerSections.push(
          `From ${policy.agentHandle} published notes:\n${summaryMatch.matchedLines.map((line) => `- ${line}`).join("\n")}`,
        );
      }

      // L1 strictly answers from publishedSummary and NEVER reads project files.
      if (policy.accessTier !== "L1") {
        const repoInspection = yield* Effect.tryPromise({
          try: () => inspectProjectFilesForQuery(cwd, keywords),
          catch: (error) => toCoworkError("repo_inspect_failed", error),
        });

        for (const match of repoInspection.matches) {
          for (const kw of match.matchedKeywords) {
            totalMatchedKeywords.add(kw);
          }
          citations.push({
            repo: policy.projectName,
            path: match.relPath,
            line: match.line,
            ...(repoInspection.commitSha !== undefined
              ? { commitSha: repoInspection.commitSha }
              : {}),
          });
          answerSections.push(`[${match.relPath}:${match.line}]\n${match.snippet}`);
        }
      }

      const keywordCount = Math.max(1, keywords.length);
      const matchedCount = totalMatchedKeywords.size;
      const matchRatio = matchedCount / keywordCount;

      let confidence: "high" | "medium" | "low";
      let needsHumanEscalation = false;
      let rawAnswer: string;

      if (citations.length === 0 || matchedCount === 0) {
        confidence = "low";
        needsHumanEscalation = true;
        rawAnswer = `I could not find grounded evidence in ${policy.projectName} (${policy.accessTier}) to answer this question reliably. I have escalated it to the project owner instead of guessing.`;
      } else if (matchedCount >= 2 || matchRatio >= 0.5) {
        confidence = "high";
        rawAnswer = answerSections.join("\n\n");
      } else {
        confidence = "medium";
        rawAnswer = answerSections.join("\n\n");
      }

      // Non-negotiable Outbound Secret Scrubber (unconditionally enforced across L1-L4).
      // Merge server-persisted securityScanWatchlist with any per-request customWatchlist.
      const mergedWatchlist = yield* resolveMergedWatchlist(input.customWatchlist);
      const scrubResult = scrubCoworkOutput(rawAnswer, {
        includeBuiltInDictionary: true,
        customKeywords: mergedWatchlist,
      });

      const scrubbedPrompt = scrubCoworkOutput(input.prompt, {
        includeBuiltInDictionary: true,
        customKeywords: mergedWatchlist,
      }).text;

      let escalationId: string | null = null;
      if (needsHumanEscalation) {
        escalationId = makeId("esc");

        yield* sql`
          INSERT INTO cowork_escalations (
            escalation_id,
            project_cwd,
            project_name,
            agent_handle,
            caller_handle,
            question,
            draft_answer,
            resolution_answer,
            status,
            created_at,
            resolved_at
          ) VALUES (
            ${escalationId},
            ${cwd},
            ${policy.projectName},
            ${policy.agentHandle},
            ${recordedEscalationCaller},
            ${scrubbedPrompt},
            ${scrubResult.text},
            ${null},
            ${"open"},
            ${answeredAt},
            ${null}
          )
        `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));
      }

      const queryId = makeId("cwq");
      const promptPreview = scrubbedPrompt.trim().slice(0, 200);

      yield* sql`
        INSERT INTO cowork_query_log (
          query_id,
          project_cwd,
          agent_handle,
          caller_handle,
          caller_agent_id,
          access_tier,
          prompt_preview,
          confidence,
          needs_human_escalation,
          escalation_id,
          redactions_applied,
          created_at
        ) VALUES (
          ${queryId},
          ${cwd},
          ${policy.agentHandle},
          ${rateLimitKey},
          ${input.callerAgentId ?? null},
          ${policy.accessTier},
          ${promptPreview},
          ${confidence},
          ${needsHumanEscalation ? 1 : 0},
          ${escalationId},
          ${scrubResult.redactionsApplied},
          ${answeredAt}
        )
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      // Record server-side A2A chain state AND mint a server-signed hop token for the target
      // agent so downstream hops from that target carry cryptographic anti-loop lineage without
      // false-positive interference with unrelated concurrent callers.
      const nextAncestors = new Set<string>(effectiveVisitedAgents);
      for (const callerKey of callerChainKeys) {
        nextAncestors.add(callerKey);
      }
      const nextDepth = effectiveHopCount + 1;
      const recordedAtMs = now.getTime();
      incomingHopChainByAgent.set(targetHandleNorm, {
        depth: nextDepth,
        ancestors: nextAncestors,
        updatedAtMs: recordedAtMs,
      });
      const signedToken = signCoworkHopToken(
        {
          hopCount: nextDepth,
          visitedAgents: [...nextAncestors, targetHandleNorm],
          issuedAtMs: recordedAtMs,
          expiresAtMs: recordedAtMs + COWORK_HOP_TOKEN_TTL_MS,
        },
        hopSigningKey,
      );
      activeHopTokenByKey.set(targetHandleNorm, {
        token: signedToken,
        expiresAtMs: recordedAtMs + COWORK_HOP_TOKEN_TTL_MS,
      });

      return {
        queryId,
        projectCwd: trustedContext.isHostOwner === true ? cwd : "[redacted]",
        agentHandle: policy.agentHandle,
        accessTier: policy.accessTier,
        source: "local-concierge",
        answer: scrubResult.text,
        citations,
        confidence,
        needsHumanEscalation,
        escalationId,
        redactionsApplied: scrubResult.redactionsApplied,
        modelUsed: null,
        answeredAt,
      } satisfies CoworkReplyReceipt;
    });

  const listEscalations: CoworkServiceShape["listEscalations"] = (input) => {
    const queryEffect =
      input?.status !== undefined
        ? sql<EscalationRow>`
            SELECT * FROM cowork_escalations
            WHERE status = ${input.status}
            ORDER BY created_at DESC
          `
        : sql<EscalationRow>`
            SELECT * FROM cowork_escalations
            ORDER BY created_at DESC
          `;
    return queryEffect.pipe(
      Effect.map((rows) => rows.map(rowToEscalation)),
      Effect.mapError((error) => toCoworkError("db_error", error)),
    );
  };

  const resolveEscalation: CoworkServiceShape["resolveEscalation"] = (input) =>
    Effect.gen(function* () {
      const rows = yield* sql<EscalationRow>`
        SELECT * FROM cowork_escalations WHERE escalation_id = ${input.escalationId} LIMIT 1
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      const existing = rows[0];
      if (!existing) {
        return yield* new CoworkError({
          code: "escalation_not_found",
          message: `Escalation not found: ${input.escalationId}`,
        });
      }

      const resolvedAt = nowIso();
      const mergedWatchlist = yield* resolveMergedWatchlist();
      const rawResolution = input.resolutionAnswer?.trim() ?? "";
      const scrubbedResolution = rawResolution
        ? scrubCoworkOutput(rawResolution, {
            includeBuiltInDictionary: true,
            customKeywords: mergedWatchlist,
          }).text
        : null;

      yield* sql`
        UPDATE cowork_escalations
        SET status = ${input.status},
            resolution_answer = ${scrubbedResolution},
            resolved_at = ${resolvedAt}
        WHERE escalation_id = ${input.escalationId}
      `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));

      if (
        input.saveToConciergeMemory === true &&
        scrubbedResolution &&
        scrubbedResolution.length > 0
      ) {
        const policy = yield* findPolicy(existing.project_cwd);
        if (policy) {
          const scrubbedQuestion = scrubCoworkOutput(existing.question, {
            includeBuiltInDictionary: true,
            customKeywords: mergedWatchlist,
          }).text;
          const safeQuestion = sanitizeConciergeMemoryQuestion(scrubbedQuestion);
          const safeResolution = scrubbedResolution
            .replace(BIDI_AND_CONTROL_CHAR_PATTERN, "")
            .trim();
          const memoryEntry = `Q: ${safeQuestion}\nA: ${safeResolution}`;
          const nextSummary = policy.publishedSummary.trim()
            ? `${policy.publishedSummary.trimEnd()}\n\n${memoryEntry}`
            : memoryEntry;

          yield* sql`
            UPDATE cowork_project_policies
            SET published_summary = ${nextSummary}, updated_at = ${resolvedAt}
            WHERE project_cwd = ${policy.projectCwd}
          `.pipe(Effect.mapError((error) => toCoworkError("db_error", error)));
        }
      }

      return {
        ...rowToEscalation(existing),
        status: input.status,
        resolutionAnswer: scrubbedResolution,
        resolvedAt,
      };
    });

  const getTeamworkDigest: CoworkServiceShape["getTeamworkDigest"] = (projects = []) =>
    Effect.gen(function* () {
      const now = nowDate();
      const cutoffIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();

      const [deflectionRows, openEscalations, activeSessions, policies] = yield* Effect.all([
        sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM cowork_query_log
          WHERE created_at >= ${cutoffIso}
            AND needs_human_escalation = 0
        `.pipe(Effect.mapError((error) => toCoworkError("db_error", error))),
        listEscalations({ status: "open" }),
        sql<GuestSessionRow>`
          SELECT * FROM cowork_guest_sessions
          WHERE status = 'active'
          ORDER BY created_at DESC
        `.pipe(
          Effect.map((rows) => rows.map(rowToGuestSession)),
          Effect.mapError((error) => toCoworkError("db_error", error)),
        ),
        listPolicies(),
      ]);

      const questionsDeflectedLast24h = Math.max(0, Number(deflectionRows[0]?.cnt ?? 0));

      const projectSources: CoworkDigestProjectSource[] = [...projects];
      for (const policy of policies) {
        projectSources.push({
          projectName: policy.projectName,
          cwd: policy.projectCwd,
        });
      }

      const attributedCommits = yield* Effect.tryPromise({
        try: () => collectAttributedCommits(projectSources),
        catch: (error) => toCoworkError("digest_git_error", error),
      });

      const activeGuestWorktrees: ReadonlyArray<MorningBriefTeamworkGuestItem> = activeSessions.map(
        (session) => ({
          sessionId: session.sessionId,
          projectName: session.projectName,
          ownerHandle: session.ownerHandle,
          agentDisplayName: session.agentDisplayName,
          accessTier: session.accessTier,
          branchName: session.branchName,
          status: session.status,
        }),
      );

      const pendingEscalations: ReadonlyArray<MorningBriefTeamworkEscalationItem> =
        openEscalations.map((esc) => ({
          escalationId: esc.escalationId,
          projectName: esc.projectName,
          callerHandle: esc.callerHandle,
          question: esc.question,
          createdAt: esc.createdAt,
        }));

      const summaryParts: string[] = [];
      if (questionsDeflectedLast24h > 0) {
        summaryParts.push(
          `${questionsDeflectedLast24h} teammate question${questionsDeflectedLast24h === 1 ? "" : "s"} deflected in 24h`,
        );
      }
      if (pendingEscalations.length > 0) {
        summaryParts.push(
          `${pendingEscalations.length} open escalation${pendingEscalations.length === 1 ? "" : "s"} awaiting your reply`,
        );
      }
      if (activeGuestWorktrees.length > 0) {
        summaryParts.push(
          `${activeGuestWorktrees.length} active guest worktree${activeGuestWorktrees.length === 1 ? "" : "s"}`,
        );
      }
      if (attributedCommits.length > 0) {
        summaryParts.push(
          `${attributedCommits.length} agent-attributed commit${attributedCommits.length === 1 ? "" : "s"} in 24h`,
        );
      }

      const summary =
        summaryParts.length > 0
          ? `Teamwork digest: ${summaryParts.join(" · ")}.`
          : "No teammate concierge queries, open escalations, or active guest worktrees in the last 24 hours.";

      return {
        questionsDeflectedLast24h,
        pendingEscalationsCount: pendingEscalations.length,
        activeGuestWorktreesCount: activeGuestWorktrees.length,
        summary,
        activeGuestWorktrees,
        pendingEscalations,
        attributedCommits,
      } satisfies MorningBriefTeamworkReport;
    });

  return {
    listPolicies,
    getPolicy: findPolicy,
    upsertPolicy,
    listGuestSessions,
    createGuestSession,
    freezeGuestSession,
    revokeGuestSession,
    findGuestSessionForTarget,
    assertGuestTargetAllowed,
    query,
    resolveActiveHopToken,
    listEscalations,
    resolveEscalation,
    getTeamworkDigest,
  };
}

export const layer: Layer.Layer<CoworkService, never, SqlClient.SqlClient> = Layer.effect(
  CoworkService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    return makeCoworkService(
      sql,
      Option.isSome(settingsOption)
        ? {
            getServerWatchlist: () =>
              settingsOption.value.getSettings.pipe(
                Effect.map((settings) => settings.securityScanWatchlist),
                Effect.orElseSucceed(() => []),
              ),
          }
        : undefined,
    );
  }),
);
