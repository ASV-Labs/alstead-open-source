// @effect-diagnostics globalDate:off
// @effect-diagnostics globalTimers:off
/**
 * Confirmation, standing conversation grants, and interactive approval queue for HALO
 *
 * Combines frame-bound one-shot confirmations & 20-minute non-destructive
 * conversation grants (`GRANT_NEVER_APPS` enforced) with an async interactive approval
 * queue for HALO's HUD / WebSocket RPC approval flow (including TTL expiry and
 * emergency kill-switch cancellation).
 *
 * @module halo/ConfirmationState
 */
import type {
  HaloGrant,
  HaloGrantable,
  HaloPendingApproval,
  HaloPoint,
  HaloRect,
} from "@alstead/contracts";

import { isGrantNeverApp } from "./HaloPolicy.ts";

/** Standing conversation grant ceiling (20 minutes). */
export const GRANT_TTL_MS = 20 * 60_000;
/** Default interactive HUD approval timeout (2 minutes). */
export const DEFAULT_APPROVAL_TTL_MS = 2 * 60_000;

export interface PendingConfirmation {
  readonly id: string;
  readonly description: string;
  readonly member: string;
  readonly input: Record<string, unknown>;
  readonly target?: string | undefined;
  readonly at: number;
  readonly grantable?: HaloGrantable | undefined;
}

export interface ArmedConfirmation extends PendingConfirmation {
  readonly grant?: HaloGrant | undefined;
  readonly expired?: true | undefined;
}

export interface RequestApprovalSpec {
  readonly threadId?: string | null | undefined;
  readonly toolName: string;
  readonly actionKind: string;
  readonly summary: string;
  readonly reason: string;
  readonly guardCode: string;
  readonly app?: string | null | undefined;
  readonly targetLabel?: string | null | undefined;
  readonly targetRole?: string | null | undefined;
  readonly targetPoint?: HaloPoint | null | undefined;
  readonly grantable?: HaloGrantable | null | undefined;
  readonly ttlMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type ApprovalResolution =
  | { readonly outcome: "allow"; readonly grant?: HaloGrant | undefined }
  | { readonly outcome: "deny" }
  | { readonly outcome: "expired" }
  | { readonly outcome: "cancelled"; readonly reason: string };

interface ActiveInteractiveApproval {
  readonly approval: HaloPendingApproval;
  readonly resolve: (res: ApprovalResolution) => void;
  readonly timer: NodeJS.Timeout;
  readonly cleanup?: (() => void) | undefined;
}

interface StoredGrant {
  readonly grant: HaloGrant;
  suspended: boolean;
}

export class ConfirmationState {
  pending: PendingConfirmation | undefined;
  conversationId = "";

  private armed = false;
  private armedAt: number | undefined;
  private seq = 0;
  private approvalSeq = 0;
  private readonly grants = new Map<string, StoredGrant>();
  private readonly interactive = new Map<string, ActiveInteractiveApproval>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly grantTtlMs: number;
  private readonly approvalTtlMs: number;

  private static readonly JUDGED = Symbol("halo.judgedTarget");
  private static readonly AIM_TOLERANCE_PX = 40;
  private static readonly AIM_KEYS: ReadonlySet<string> = new Set([
    "coordinate",
    "start_coordinate",
  ]);
  private static readonly LANDS_WITHIN_MS = 60_000;

  constructor(
    opts: {
      readonly ttlMs?: number | undefined;
      readonly now?: (() => number) | undefined;
      readonly grantTtlMs?: number | undefined;
      readonly approvalTtlMs?: number | undefined;
    } = {},
  ) {
    this.ttlMs = opts.ttlMs ?? 3 * 60_000;
    this.now = opts.now ?? Date.now;
    this.grantTtlMs = opts.grantTtlMs ?? GRANT_TTL_MS;
    this.approvalTtlMs = opts.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  beginConversation(chainId: string): void {
    if (chainId !== this.conversationId) {
      this.endConversation();
    } else {
      for (const entry of this.grants.values()) entry.suspended = false;
    }
    this.conversationId = chainId;
  }

  ask(
    description: string,
    member: string,
    input: Record<string, unknown>,
    grantable?: HaloGrantable,
  ): PendingConfirmation {
    const target = ConfirmationState.judgedOf(input);
    const allowedGrantable =
      grantable && grantable.app && !isGrantNeverApp(grantable.app) ? grantable : undefined;
    this.pending = {
      id: `confirm_${++this.seq}`,
      description,
      member,
      input,
      ...(target !== undefined ? { target } : {}),
      at: this.now(),
      ...(allowedGrantable ? { grantable: allowedGrantable } : {}),
    };
    this.armed = false;
    this.armedAt = undefined;
    return this.pending;
  }

  arm(record?: (grant: HaloGrant) => void): ArmedConfirmation | undefined {
    if (!this.pending) return undefined;
    if (this.expired) {
      if (this.landing) return this.pending;
      this.armed = false;
      this.armedAt = undefined;
      return { ...this.pending, expired: true };
    }
    this.armed = true;
    this.armedAt = this.now();
    const g = this.pending.grantable;
    if (!g || !record || isGrantNeverApp(g.app)) return this.pending;
    const grant = this.issueGrant(g);
    if (!grant) return this.pending;
    record(grant);
    return { ...this.pending, grant };
  }

  issueGrant(grantable: HaloGrantable): HaloGrant | undefined {
    const app = grantable.app.trim();
    if (!app || isGrantNeverApp(app)) return undefined;
    const key = ConfirmationState.grantKey(app, grantable.actionClass);
    const createdAt = this.now();
    const grant: HaloGrant = {
      key,
      app,
      actionClass: grantable.actionClass,
      createdAt,
      expiresAt: createdAt + this.grantTtlMs,
    };
    this.grants.set(key, { grant, suspended: false });
    return grant;
  }

  granted(app: string | undefined, actionClass: "click" | "type" | undefined): boolean {
    if (!app || !actionClass) return false;
    if (isGrantNeverApp(app)) return false;
    const key = ConfirmationState.grantKey(app, actionClass);
    const entry = this.grants.get(key);
    if (!entry) return false;
    if (this.now() > entry.grant.expiresAt) {
      this.grants.delete(key);
      return false;
    }
    return !entry.suspended;
  }

  revokeGrant(key: string): boolean {
    const trimmed = key.trim();
    if (!trimmed) return false;
    if (trimmed.toLowerCase() === "all") {
      const had = this.grants.size > 0;
      this.grants.clear();
      return had;
    }
    if (this.grants.delete(trimmed)) return true;
    const lower = trimmed.toLowerCase();
    for (const [k] of this.grants) {
      if (k.toLowerCase() === lower) {
        this.grants.delete(k);
        return true;
      }
    }
    return false;
  }

  get activeGrants(): readonly HaloGrant[] {
    const t = this.now();
    for (const [k, entry] of this.grants) {
      if (t > entry.grant.expiresAt) this.grants.delete(k);
    }
    const out: HaloGrant[] = [];
    for (const entry of this.grants.values()) {
      if (!entry.suspended) out.push(entry.grant);
    }
    return out;
  }

  endConversation(): void {
    this.dropQuestion();
    this.grants.clear();
  }

  get expired(): boolean {
    const p = this.pending;
    return p !== undefined && this.now() - p.at > this.ttlMs;
  }

  get landing(): boolean {
    if (!this.armed || !this.pending || this.armedAt === undefined) return false;
    return !this.expired || this.now() - this.armedAt <= ConfirmationState.LANDS_WITHIN_MS;
  }

  consume(member: string, input: Record<string, unknown>): boolean {
    if (!this.armed || !this.pending) return false;
    if (!this.landing) {
      this.armed = false;
      this.armedAt = undefined;
      return false;
    }
    const same =
      this.pending.member === member &&
      this.pending.target === ConfirmationState.judgedOf(input) &&
      ConfirmationState.sameTarget(this.pending.input, input);
    if (!same) return false;
    this.dropQuestion();
    return true;
  }

  clear(): void {
    this.dropQuestion();
    for (const entry of this.grants.values()) entry.suspended = true;
  }

  dropQuestion(): void {
    this.pending = undefined;
    this.armed = false;
    this.armedAt = undefined;
  }

  // ── Interactive Async Approval Queue (HUD / RPC) ──────────────────────────

  requestApproval(spec: RequestApprovalSpec): {
    readonly approval: HaloPendingApproval;
    readonly promise: Promise<ApprovalResolution>;
  } {
    const id = `halo_appr_${++this.approvalSeq}`;
    const createdAt = this.now();
    const ttl = spec.ttlMs ?? this.approvalTtlMs;
    const expiresAt = createdAt + ttl;

    const grantable =
      spec.grantable && spec.grantable.app.trim().length > 0 && !isGrantNeverApp(spec.grantable.app)
        ? { app: spec.grantable.app.trim(), actionClass: spec.grantable.actionClass }
        : null;

    const approval: HaloPendingApproval = {
      id,
      threadId: spec.threadId ?? null,
      toolName: spec.toolName,
      actionKind: spec.actionKind,
      summary: spec.summary,
      reason: spec.reason,
      guardCode: spec.guardCode,
      app: spec.app ?? null,
      targetLabel: spec.targetLabel ?? null,
      targetRole: spec.targetRole ?? null,
      targetPoint: spec.targetPoint ?? null,
      grantable,
      createdAt,
      expiresAt,
    };

    if (spec.signal?.aborted) {
      return {
        approval,
        promise: Promise.resolve({ outcome: "cancelled", reason: "aborted" }),
      };
    }

    const promise = new Promise<ApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        const active = this.interactive.get(id);
        if (!active) return;
        this.interactive.delete(id);
        active.cleanup?.();
        resolve({ outcome: "expired" });
      }, ttl);

      const signal = spec.signal;
      let cleanup: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          this.cancelApproval(id, "aborted");
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.interactive.set(id, { approval, resolve, timer, cleanup });
    });

    return { approval, promise };
  }

  cancelApproval(id: string, reason = "cancelled"): boolean {
    const active = this.interactive.get(id);
    if (!active) return false;
    this.interactive.delete(id);
    clearTimeout(active.timer);
    active.cleanup?.();
    active.resolve({ outcome: "cancelled", reason });
    return true;
  }

  resolveApproval(
    id: string,
    decision: "allow" | "deny",
    grantForConversation = false,
  ): {
    readonly resolved: boolean;
    readonly approval?: HaloPendingApproval | undefined;
    readonly grant?: HaloGrant | undefined;
  } {
    const active = this.interactive.get(id);
    if (!active) return { resolved: false };
    this.interactive.delete(id);
    clearTimeout(active.timer);
    active.cleanup?.();

    if (decision === "deny") {
      active.resolve({ outcome: "deny" });
      return { resolved: true, approval: active.approval };
    }

    let grant: HaloGrant | undefined;
    if (grantForConversation && active.approval.grantable) {
      grant = this.issueGrant(active.approval.grantable);
    }
    active.resolve(grant ? { outcome: "allow", grant } : { outcome: "allow" });
    return {
      resolved: true,
      approval: active.approval,
      ...(grant ? { grant } : {}),
    };
  }

  cancelAllApprovals(reason = "killed"): {
    readonly count: number;
    readonly ids: ReadonlyArray<string>;
  } {
    const ids: string[] = [];
    for (const [id, active] of this.interactive) {
      clearTimeout(active.timer);
      this.interactive.delete(id);
      active.cleanup?.();
      ids.push(id);
      active.resolve({ outcome: "cancelled", reason });
    }
    this.clear();
    return { count: ids.length, ids };
  }

  listPendingApprovals(): ReadonlyArray<HaloPendingApproval> {
    const t = this.now();
    const out: HaloPendingApproval[] = [];
    for (const [id, active] of this.interactive) {
      if (t > active.approval.expiresAt) {
        clearTimeout(active.timer);
        this.interactive.delete(id);
        active.cleanup?.();
        active.resolve({ outcome: "expired" });
        continue;
      }
      out.push(active.approval);
    }
    return out;
  }

  // ── Target Fingerprinting Helpers ─────────────────────────────────────────

  static judged(
    input: Record<string, unknown>,
    app: string | undefined,
    thing: readonly (string | undefined)[],
    frame?: HaloRect | null,
  ): Record<string, unknown> {
    const box =
      frame &&
      [frame.x, frame.y, frame.w, frame.h].every((n) => typeof n === "number" && Number.isFinite(n))
        ? `[${Math.round(frame.x)},${Math.round(frame.y)} ${Math.round(frame.w)}x${Math.round(frame.h)}]`
        : undefined;
    const words = [app, ...thing, box]
      .filter((s): s is string => typeof s === "string" && s.length > 0)
      .join(" · ");
    return { ...input, [ConfirmationState.JUDGED]: words };
  }

  static grantKey(app: string, actionClass: string): string {
    return `${app.trim().toLowerCase()}:${actionClass.trim().toLowerCase()}`;
  }

  private static judgedOf(input: Record<string, unknown>): string | undefined {
    const words = (input as Record<symbol, unknown>)[ConfirmationState.JUDGED];
    return typeof words === "string" ? words : undefined;
  }

  private static sameTarget(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (ConfirmationState.AIM_KEYS.has(key) && ConfirmationState.near(a[key], b[key])) continue;
      if (!ConfirmationState.deepEqual(a[key], b[key])) return false;
    }
    return true;
  }

  private static near(a: unknown, b: unknown): boolean {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) return false;
    if (![...a, ...b].every((n) => typeof n === "number" && Number.isFinite(n))) return false;
    const tol = ConfirmationState.AIM_TOLERANCE_PX;
    return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
  }

  private static deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      return a.every((v, i) => ConfirmationState.deepEqual(v, b[i]));
    }
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (!ConfirmationState.deepEqual(x[key], y[key])) return false;
    }
    return true;
  }
}
