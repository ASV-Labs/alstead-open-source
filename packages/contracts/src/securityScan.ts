import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { NonNegativeNumber } from "./taskRouting.ts";

export const SECURITY_SCAN_WS_METHODS = {
  securityScanRun: "securityScan.run",
  securityScanUnstageAndIgnore: "securityScan.unstageAndIgnore",
  securityScanAllowlistFinding: "securityScan.allowlistFinding",
} as const;

export const SecurityScanScope = Schema.Literals(["changes", "project"]);
export type SecurityScanScope = typeof SecurityScanScope.Type;

export const SecurityScanSeverity = Schema.Literals(["critical", "high", "medium", "low"]);
export type SecurityScanSeverity = typeof SecurityScanSeverity.Type;

export const SecurityScanCategory = Schema.Literals([
  "secret",
  "sensitive-file",
  "code-sast",
  "agent-security",
  "confidential-term",
  "patchline-advisory",
  "patchline-hardening",
]);
export type SecurityScanCategory = typeof SecurityScanCategory.Type;

export const SecurityScanPolicy = Schema.Literals(["block-high", "warn", "off"]);
export type SecurityScanPolicy = typeof SecurityScanPolicy.Type;

export const SecurityScanFinding = Schema.Struct({
  /** Deterministic allowlist fingerprint (`<ruleId>:<relativePath>:<hash>`). */
  id: TrimmedNonEmptyString,
  ruleId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  category: SecurityScanCategory,
  severity: SecurityScanSeverity,
  /** Path relative to the scanned project root. */
  filePath: Schema.String,
  /** 1-based line number, or 0 for whole-file / dependency-level findings. */
  line: NonNegativeInt,
  /** Strictly masked snippet; raw secret bytes never cross IPC or logs. */
  redactedSnippet: Schema.String,
  explanation: TrimmedNonEmptyString,
  remediation: TrimmedNonEmptyString,
  /** Secret-free prompt ready to send to an agent (or Patchline's data-only fix prompt). */
  fixPrompt: TrimmedNonEmptyString,
  canUnstageAndGitignore: Schema.Boolean,
  patchlineAdvisoryId: Schema.optional(TrimmedNonEmptyString),
  patchlineUrgency: Schema.optional(TrimmedNonEmptyString),
  patchlineCisaKev: Schema.optional(Schema.Boolean),
  patchlineFixedVersion: Schema.optional(Schema.String),
  patchlineUrl: Schema.optional(Schema.String),
});
export type SecurityScanFinding = typeof SecurityScanFinding.Type;

export const SecurityScanCounts = Schema.Struct({
  critical: NonNegativeInt,
  high: NonNegativeInt,
  medium: NonNegativeInt,
  low: NonNegativeInt,
  total: NonNegativeInt,
});
export type SecurityScanCounts = typeof SecurityScanCounts.Type;

export const SecurityScanPatchlineSource = Schema.Literals([
  "live",
  "cached",
  "offline",
  "disabled",
]);
export type SecurityScanPatchlineSource = typeof SecurityScanPatchlineSource.Type;

export const SecurityScanPatchlineStatus = Schema.Struct({
  enabled: Schema.Boolean,
  source: SecurityScanPatchlineSource,
  advisoriesChecked: NonNegativeInt,
  matchedCount: NonNegativeInt,
  hardeningCount: NonNegativeInt,
  generatedAt: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type SecurityScanPatchlineStatus = typeof SecurityScanPatchlineStatus.Type;

export const SecurityScanRunInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  scope: Schema.optional(SecurityScanScope),
  includePatchline: Schema.optional(Schema.Boolean),
  includeBuiltInDictionary: Schema.optional(Schema.Boolean),
  customKeywords: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type SecurityScanRunInput = typeof SecurityScanRunInput.Type;

export const SecurityScanResult = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  scope: SecurityScanScope,
  scannedAt: IsoDateTime,
  durationMs: NonNegativeNumber,
  filesScanned: NonNegativeInt,
  ignoredCount: NonNegativeInt,
  findings: Schema.Array(SecurityScanFinding),
  counts: SecurityScanCounts,
  gitleaksAvailable: Schema.Boolean,
  patchline: SecurityScanPatchlineStatus,
});
export type SecurityScanResult = typeof SecurityScanResult.Type;

export const SecurityScanUnstageAndIgnoreInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  filePath: TrimmedNonEmptyString,
});
export type SecurityScanUnstageAndIgnoreInput = typeof SecurityScanUnstageAndIgnoreInput.Type;

export const SecurityScanUnstageAndIgnoreResult = Schema.Struct({
  filePath: TrimmedNonEmptyString,
  unstaged: Schema.Boolean,
  addedToGitignore: Schema.Boolean,
});
export type SecurityScanUnstageAndIgnoreResult = typeof SecurityScanUnstageAndIgnoreResult.Type;

export const SecurityScanAllowlistFindingInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  note: Schema.optional(Schema.String),
});
export type SecurityScanAllowlistFindingInput = typeof SecurityScanAllowlistFindingInput.Type;

export const SecurityScanAllowlistFindingResult = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  added: Schema.Boolean,
  ignoreFilePath: TrimmedNonEmptyString,
});
export type SecurityScanAllowlistFindingResult = typeof SecurityScanAllowlistFindingResult.Type;

export class SecurityScanError extends Schema.TaggedError<SecurityScanError>()(
  "SecurityScanError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export const WsSecurityScanRunRpc = Rpc.make(SECURITY_SCAN_WS_METHODS.securityScanRun, {
  payload: SecurityScanRunInput,
  success: SecurityScanResult,
  error: Schema.Union([SecurityScanError, EnvironmentAuthorizationError]),
});

export const WsSecurityScanUnstageAndIgnoreRpc = Rpc.make(
  SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore,
  {
    payload: SecurityScanUnstageAndIgnoreInput,
    success: SecurityScanUnstageAndIgnoreResult,
    error: Schema.Union([SecurityScanError, EnvironmentAuthorizationError]),
  },
);

export const WsSecurityScanAllowlistFindingRpc = Rpc.make(
  SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding,
  {
    payload: SecurityScanAllowlistFindingInput,
    success: SecurityScanAllowlistFindingResult,
    error: Schema.Union([SecurityScanError, EnvironmentAuthorizationError]),
  },
);
