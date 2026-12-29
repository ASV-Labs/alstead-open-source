// @effect-diagnostics globalDate:off
/**
 * Zero-PII allowlisted telemetry ring buffer for HALO
 *
 * Modeled on `desktop-control/core/engine.py:EventLog`: every string field (`event`,
 * `kind`, `verdict`, `reason`) MUST belong to a strict fixed vocabulary. Any unknown
 * string is unconditionally stored as `"redacted"`, so typed text, control labels,
 * window titles, or URLs can NEVER leak into telemetry logs even by mistake.
 *
 * @module halo/HaloEventLog
 */
import type { HaloEventLogEntry } from "@alstead/contracts";

export const HALO_EVENT_LOG_MAX_ENTRIES = 200;

export const HALO_EVENT_VOCABULARY: ReadonlySet<string> = new Set([
  // Lifecycle & control events
  "armed",
  "disarmed",
  "kill",
  "settings-updated",
  "permissions-checked",
  "permission-requested",
  "helpers-restarted",
  "annotations-cleared",
  "grant-issued",
  "grant-revoked",
  // Action & safety pipeline events
  "verdict",
  "performed",
  "dropped-stale",
  "cancelled",
  "takeover",
  "review-pending",
  "approved",
  "auto-approved",
  "declined",
  "expired",
  "error",
  "overlay",
  "retry",
  "double-probe",
  "incognito-blocked",
  "injection-detected",
  "secrets-redacted",
  "local-procedure",
  "workflow-saved",
  "workflow-deleted",
  "tainted-window",
  "stale-observation",
  "reconcile-ambiguous",
  "budget-exceeded",
  "circuit-breaker",
  "grounder-ax",
  "grounder-visual",
  "grounder-refined",
  "grounder-miss",
  "grounder-error",
  // Action & tool kinds
  "screenshot",
  "zoom",
  "list_windows",
  "frontmost",
  "find_element",
  "locate",
  "element_at",
  "focused_text",
  "cursor",
  "ax_tree",
  "click",
  "double",
  "right",
  "click_element",
  "click_target",
  "drag",
  "scroll",
  "type",
  "key",
  "app",
  "open_app",
  "focus_app",
  "browser_read",
  "browser_find",
  "browser_click",
  "browser_tabs",
  "annotate",
  "run_steps",
  "test_screenshot",
  "test_locate",
  "live_context",
  // Verdicts
  "allow",
  "run",
  "review",
  "confirm",
  "refuse",
  // Guard & policy reason codes
  "ok",
  "announced",
  "partial-speech",
  "out-of-frame",
  "unknown-control",
  "wrong-frame",
  "unidentified-target",
  "consequential-key",
  "unknown-kind",
  "no-text-field",
  "enter-may-send",
  "unknown-key",
  "effect-send",
  "effect-publish",
  "effect-delete",
  "effect-pay",
  "effect-credentials",
  "effect-permission",
  "policy-confirm",
  "policy-refuse",
  "policy-hold",
  "policy-read-confirm",
  "screen-locked",
  "hands-off-app",
  "granted",
  // Error codes
  "unsupported_platform",
  "helper_unavailable",
  "disarmed",
  "permission_denied",
  "guard_refused",
  "approval_denied",
  "approval_expired",
  "stale_frame",
  "ambiguous_outcome",
  "budget_exceeded",
  "busy",
  "focus_moved",
  "not_found",
  "bad_request",
  "timeout",
  "internal",
  // Fallback marker
  "redacted",
]);

export interface HaloEventFields {
  readonly kind?: string | undefined;
  readonly verdict?: string | undefined;
  readonly reason?: string | undefined;
  readonly ms?: number | undefined;
}

export class HaloEventLog {
  private readonly maxEntries: number;
  private readonly vocabulary: ReadonlySet<string>;
  private readonly now: () => Date;
  private readonly buffer: HaloEventLogEntry[] = [];
  private seq = 0;

  constructor(
    opts: {
      readonly maxEntries?: number | undefined;
      readonly vocabulary?: ReadonlySet<string> | undefined;
      readonly now?: (() => Date) | undefined;
    } = {},
  ) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? HALO_EVENT_LOG_MAX_ENTRIES);
    this.vocabulary = opts.vocabulary ?? HALO_EVENT_VOCABULARY;
    this.now = opts.now ?? (() => new Date());
  }

  private safe(value: string): string {
    return this.vocabulary.has(value) ? value : "redacted";
  }

  record(event: string, fields: HaloEventFields = {}): HaloEventLogEntry {
    const entry: HaloEventLogEntry = {
      id: ++this.seq,
      ts: this.now().toISOString(),
      event: this.safe(event),
      ...(fields.kind !== undefined ? { kind: this.safe(fields.kind) } : {}),
      ...(fields.verdict !== undefined ? { verdict: this.safe(fields.verdict) } : {}),
      ...(fields.reason !== undefined ? { reason: this.safe(fields.reason) } : {}),
      ...(typeof fields.ms === "number" && Number.isFinite(fields.ms)
        ? { ms: Math.round(fields.ms * 100) / 100 }
        : {}),
    };
    this.buffer.push(entry);
    if (this.buffer.length > this.maxEntries) {
      this.buffer.splice(0, this.buffer.length - this.maxEntries);
    }
    return entry;
  }

  entries(): ReadonlyArray<HaloEventLogEntry> {
    return this.buffer.slice();
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
