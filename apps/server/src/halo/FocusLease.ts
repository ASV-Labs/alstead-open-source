// @effect-diagnostics globalDate:off
// @effect-diagnostics globalTimers:off
/**
 * Multi-thread desktop focus lease for HALO
 *
 * Ensures only one agent thread holds the pointer, keyboard, and frontmost window
 * at a time. Respects "the user's hands win": threads yield while the user is typing
 * or clicking (`USER_QUIET_MS`), never re-front over an app the user manually switched
 * to, and allow priority preemption only after `MIN_HOLD_MS` and never mid-op.
 *
 * @module halo/FocusLease
 */
import {
  isHandsBusyMessage,
  NativeRequestError,
  type FrontmostInfo,
  type NativeHands,
  type UserIdle,
} from "./NativeHandsProcess.ts";

/** A holder that has not acted for this long yields to the next waiter. */
export const LEASE_IDLE_MS = 3_000;
/** Minimum hold before a priority taker may preempt a non-priority holder (never mid-op). */
export const MIN_HOLD_MS = 1_500;
/** Time to let a re-fronted app settle at the front after `focus_app`. */
export const SETTLE_MS = 300;
/** Maximum wait time for a thread acquiring the desktop lease. */
export const WAIT_MAX_MS = 8_000;
/** User physical input within this window means the user's hands are on the machine. */
export const USER_QUIET_MS = 1_500;
/** Poll interval when waiting for the lease or user quiet window. */
export const USER_IDLE_POLL_MS = 250;
/** TTL after which an agent-activated app reverts to being treated as user-owned. */
export const ACTIVATED_TTL_MS = 5 * 60_000;

export type LeaseRelease = "turn-end" | "question" | "idle" | "done" | "cut" | "busy";

export type LeaseOutcome =
  | { readonly ok: true; readonly refocused?: string; readonly waitedMs?: number }
  | { readonly ok: false; readonly reason: string; readonly busy?: true };

export interface AcquireOptions {
  /** Priority taker (interactive command): preempts after MIN_HOLD_MS, skips stale-focus gate. */
  readonly priority: boolean;
  /** App this actor intends to work in (used for re-fronting on hand-over). */
  readonly app?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** Admission rank for non-priority threads: lower rank wins the next free lease. */
  readonly rank?: number | undefined;
}

export interface FocusLeaseOptions {
  /** Helper used for `frontmost` and `focus_app`. */
  readonly hands: NativeHands;
  /** Helper used for `user_idle` (must be the acting helper so synthetic events are excluded). */
  readonly userIdle?: NativeHands | undefined;
  readonly userName?: (() => string) | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly pollMs?: number | undefined;
}

interface RefrontOptions {
  readonly waitMs: number;
  readonly priority: boolean;
  readonly explicitApp: boolean;
  readonly signal?: AbortSignal | undefined;
}

function quietWaitMs(o: AcquireOptions, leftMs: number): number {
  if (o.priority) return Math.min(o.timeoutMs ?? WAIT_MAX_MS, WAIT_MAX_MS);
  return Math.max(0, Math.min(leftMs, WAIT_MAX_MS));
}

interface Holder {
  readonly actor: string;
  readonly priority: boolean;
  readonly since: number;
  lastActAt: number;
}

interface Activation {
  readonly actor: string;
  readonly at: number;
}

export class FocusLease {
  private readonly opts: FocusLeaseOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly idleHands: NativeHands;
  private held: Holder | undefined;
  private inFlight = 0;
  private readonly remembered = new Map<string, string>();
  private readonly intended = new Map<string, string>();
  private readonly activations = new Map<string, Activation>();
  private generation = 0;
  private readonly waiters = new Map<string, number>();

  constructor(opts: FocusLeaseOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.idleHands = opts.userIdle ?? opts.hands;
  }

  get holder(): string | undefined {
    return this.held?.actor;
  }

  get holding(): { readonly actor: string; readonly since: number } | undefined {
    return this.held ? { actor: this.held.actor, since: this.held.since } : undefined;
  }

  info():
    | {
        readonly holder: string;
        readonly app: string | null;
        readonly since: number;
        readonly inFlight: number;
      }
    | undefined {
    const h = this.held;
    if (!h) return undefined;
    return {
      holder: h.actor,
      app: this.appOf(h.actor) ?? null,
      since: h.since,
      inFlight: this.inFlight,
    };
  }

  rememberFront(actor: string, app: string): void {
    if (!app) return;
    this.remembered.set(actor, app);
    this.activate(app, actor);
  }

  activated(app: string, actor = "halo"): void {
    if (app) this.activate(app, actor);
  }

  isActivated(app: string): boolean {
    const key = appKey(app);
    const entry = this.activations.get(key);
    if (!entry) return false;
    if (this.now() - entry.at > ACTIVATED_TTL_MS) {
      this.activations.delete(key);
      return false;
    }
    return true;
  }

  forget(actor: string): void {
    this.remembered.delete(actor);
    this.intended.delete(actor);
    for (const [k, entry] of this.activations) {
      if (entry.actor === actor) this.activations.delete(k);
    }
    if (this.held?.actor === actor) {
      this.held = undefined;
      this.inFlight = 0;
    }
  }

  /** Clear sticky per-actor remembered app without forgetting agent-activated app ownership. */
  clearRemembered(actor: string): void {
    this.remembered.delete(actor);
    this.intended.delete(actor);
  }

  appOf(actor: string): string | undefined {
    return this.remembered.get(actor) ?? this.intended.get(actor);
  }

  get waiting(): readonly string[] {
    return [...this.waiters.entries()].sort((a, b) => a[1] - b[1]).map(([actor]) => actor);
  }

  private behindInLine(actor: string): string | undefined {
    const mine = this.waiters.get(actor);
    if (mine === undefined) return undefined;
    for (const [other, rank] of this.waiters) {
      if (other !== actor && rank < mine) return `${other} is ahead in line`;
    }
    return undefined;
  }

  async acquire(actor: string, o: AcquireOptions): Promise<LeaseOutcome> {
    if (o.app) this.intended.set(actor, o.app);
    const gen = this.generation;
    const deadline = this.now() + (o.timeoutMs ?? WAIT_MAX_MS);
    let reason = "the screen is busy";

    if (!o.priority) {
      this.waiters.set(actor, o.rank ?? Number.POSITIVE_INFINITY);
    }

    try {
      for (;;) {
        if (o.signal?.aborted) return { ok: false, reason: "cancelled" };
        if (this.generation !== gen) return { ok: false, reason: "cut" };

        const h = this.held;
        if (h?.actor === actor) {
          h.lastActAt = this.now();
          return { ok: true };
        }

        let blocked =
          this.blockedBy(actor, o.priority) ?? (o.priority ? undefined : this.behindInLine(actor));

        if (!blocked) {
          const gate = o.priority ? undefined : await this.threadGate(actor);
          if (o.signal?.aborted) return { ok: false, reason: "cancelled" };
          if (this.generation !== gen) return { ok: false, reason: "cut" };
          if (this.held?.actor === actor) return { ok: true };

          blocked =
            this.blockedBy(actor, o.priority) ??
            gate ??
            (o.priority ? undefined : this.behindInLine(actor));

          if (!blocked) {
            const now = this.now();
            this.held = { actor, priority: o.priority, since: now, lastActAt: now };
            this.waiters.delete(actor);
            return this.settle(actor, gen, {
              waitMs: quietWaitMs(o, deadline - now),
              priority: o.priority,
              explicitApp: Boolean(o.app),
              signal: o.signal,
            });
          }
        }

        reason = blocked;
        if (this.now() >= deadline) return { ok: false, reason };
        await this.sleep(this.opts.pollMs ?? USER_IDLE_POLL_MS);
      }
    } finally {
      this.waiters.delete(actor);
    }
  }

  private blockedBy(actor: string, priority: boolean): string | undefined {
    const h = this.held;
    if (!h || h.actor === actor) return undefined;
    const now = this.now();
    if (priority) {
      if (this.inFlight === 0 && (h.priority || now - h.since >= MIN_HOLD_MS)) {
        return undefined;
      }
      return `${h.actor} is mid-action`;
    }
    if (this.inFlight === 0 && now - h.lastActAt >= LEASE_IDLE_MS) {
      return undefined;
    }
    return `${h.actor} has the screen`;
  }

  private async threadGate(actor: string): Promise<string | undefined> {
    const idle = await this.idleHands
      .request<UserIdle>("user_idle", {}, 1_500)
      .catch(() => undefined);
    const who = this.opts.userName?.() || "the user";
    if (idle && idle.foreignMs < USER_QUIET_MS) {
      return `${who} is using the keyboard or mouse`;
    }
    const front = await this.front();
    const mine = this.remembered.get(actor);
    if (front && mine && !this.isActivated(front.app) && !sameApp(mine, front.app)) {
      return `${who} is using ${front.app}`;
    }
    return undefined;
  }

  private async settle(actor: string, gen: number, o: RefrontOptions): Promise<LeaseOutcome> {
    const want = this.appOf(actor);
    if (!want) return { ok: true };
    this.inFlight += 1;
    try {
      return await this.refront(actor, want, gen, o);
    } finally {
      if (this.generation === gen && this.held?.actor === actor) {
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    }
  }

  private async refront(
    actor: string,
    want: string,
    gen: number,
    o: RefrontOptions,
  ): Promise<LeaseOutcome> {
    const t0 = this.now();
    const until = t0 + o.waitMs;
    let waitedMs = 0;

    for (;;) {
      const front = await this.front();
      const lost = this.lostSince(actor, gen);
      if (lost) return lost;

      if (!front || sameApp(front.app, want)) {
        return waitedMs > 0 ? { ok: true, waitedMs } : { ok: true };
      }

      // Never re-front over an app the user switched to manually (!isActivated).
      if (!this.isActivated(front.app)) {
        if (!o.priority || o.explicitApp) {
          const who = this.opts.userName?.() || "the user";
          this.release(actor, "busy");
          return { ok: false, reason: `${who} is using ${front.app}`, busy: true };
        }
        // Interactive priority command without an explicit target app: adopt the user's
        // newly focused app rather than stealing focus back to a stale remembered app.
        this.remembered.delete(actor);
        return waitedMs > 0 ? { ok: true, waitedMs } : { ok: true };
      }

      const idle = await this.idleHands
        .request<UserIdle>("user_idle", {}, 1_500)
        .catch(() => undefined);
      const lostIdle = this.lostSince(actor, gen);
      if (lostIdle) return lostIdle;

      if (idle === undefined || idle.foreignMs >= USER_QUIET_MS) {
        if (o.signal?.aborted) return this.stopped(actor);
        try {
          await this.opts.hands.request("focus_app", { name: want }, 3_000);
          break;
        } catch (err) {
          if (!isBusyResult(err)) {
            return this.lostSince(actor, gen) ?? { ok: true };
          }
        }
      }

      if (o.signal?.aborted) return this.stopped(actor);
      if (this.now() >= until) {
        return this.lostSince(actor, gen) ?? this.busy(actor);
      }
      await this.sleep(this.opts.pollMs ?? USER_IDLE_POLL_MS);
      waitedMs = this.now() - t0;
      if (o.signal?.aborted) return this.stopped(actor);
      const lostWait = this.lostSince(actor, gen);
      if (lostWait) return lostWait;
    }

    const lostAfter = this.lostSince(actor, gen);
    if (lostAfter) return lostAfter;
    this.activate(want, actor);

    const settleUntil = this.now() + SETTLE_MS;
    while (this.now() < settleUntil) {
      await this.sleep(Math.min(50, SETTLE_MS));
      const f = await this.front();
      const lostMid = this.lostSince(actor, gen);
      if (lostMid) return lostMid;
      if (f && sameApp(f.app, want)) break;
    }
    return waitedMs > 0 ? { ok: true, refocused: want, waitedMs } : { ok: true, refocused: want };
  }

  private stopped(actor: string): LeaseOutcome {
    this.release(actor, "cut");
    return { ok: false, reason: "cancelled" };
  }

  private busy(actor: string): LeaseOutcome {
    const who = this.opts.userName?.() || "the user";
    this.release(actor, "busy");
    return { ok: false, reason: `${who} is using the keyboard or mouse`, busy: true };
  }

  private lostSince(actor: string, gen: number): LeaseOutcome | undefined {
    if (this.generation !== gen) return { ok: false, reason: "cut" };
    const h = this.held;
    if (h?.actor === actor) return undefined;
    return { ok: false, reason: h ? `${h.actor} has the screen` : "released" };
  }

  private front(): Promise<FrontmostInfo | undefined> {
    return this.opts.hands.request<FrontmostInfo>("frontmost", {}, 1_500).catch(() => undefined);
  }

  private activate(app: string, actor: string): void {
    this.activations.set(appKey(app), { actor, at: this.now() });
  }

  private isActivatedBy(app: string, actor: string): boolean {
    const key = appKey(app);
    const entry = this.activations.get(key);
    if (!entry) return false;
    if (this.now() - entry.at > ACTIVATED_TTL_MS) {
      this.activations.delete(key);
      return false;
    }
    return entry.actor === actor;
  }

  private isOwn(actor: string, app: string): boolean {
    const r = this.remembered.get(actor);
    const i = this.intended.get(actor);
    return (
      (r !== undefined && sameApp(r, app)) ||
      (i !== undefined && sameApp(i, app)) ||
      this.isActivatedBy(app, actor)
    );
  }

  touch(actor: string, app?: string): void {
    if (app) this.rememberFront(actor, app);
    const h = this.held;
    if (h?.actor === actor) h.lastActAt = this.now();
  }

  beginOp(actor: string): void {
    if (this.held?.actor === actor) {
      this.inFlight += 1;
      this.touch(actor);
    }
  }

  endOp(actor: string): void {
    if (this.held?.actor !== actor) return;
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.touch(actor);
  }

  async act<T>(actor: string, fn: () => Promise<T>): Promise<T> {
    this.beginOp(actor);
    try {
      return await fn();
    } finally {
      this.endOp(actor);
    }
  }

  release(actor: string, why: LeaseRelease): void {
    if (this.held?.actor !== actor) return;
    this.held = undefined;
    this.inFlight = 0;
    if (why === "cut" || why === "busy" || why === "done") return;
    const gen = this.generation;
    void this.front().then((f) => {
      if (!f?.app || this.generation !== gen) return;
      if (this.held !== undefined && this.held.actor !== actor) return;
      if (this.isOwn(actor, f.app)) this.rememberFront(actor, f.app);
    });
  }

  cancelAll(_reason = "cut"): void {
    this.generation += 1;
    this.held = undefined;
    this.inFlight = 0;
    this.activations.clear();
    this.waiters.clear();
  }

  async retryBusy<T>(
    fn: () => Promise<T>,
    isBusy: (result: T) => boolean,
    o: {
      readonly signal?: AbortSignal | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ): Promise<T> {
    const gen = this.generation;
    const deadline = this.now() + (o.timeoutMs ?? WAIT_MAX_MS);
    for (;;) {
      const result = await fn();
      if (
        !isBusy(result) ||
        o.signal?.aborted ||
        this.generation !== gen ||
        this.now() >= deadline
      ) {
        return result;
      }
      await this.sleep(this.opts.pollMs ?? USER_IDLE_POLL_MS);
      if (o.signal?.aborted || this.generation !== gen) return result;
    }
  }
}

export function isBusyResult(r: unknown): boolean {
  if (r instanceof NativeRequestError) return r.detail.code === "busy";
  if (typeof r !== "object" || r === null) return false;
  const record = r as { code?: unknown; kind?: unknown; message?: unknown };
  if (record.code === "busy") return true;
  return (
    record.kind === "error" &&
    typeof record.message === "string" &&
    (record.message.startsWith("busy: ") || isHandsBusyMessage(record.message))
  );
}

function sameApp(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function appKey(app: string): string {
  return app.trim().toLowerCase();
}
