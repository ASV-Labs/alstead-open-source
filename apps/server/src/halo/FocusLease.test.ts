import { describe, expect, it } from "@effect/vitest";

import { FocusLease, LEASE_IDLE_MS, MIN_HOLD_MS, USER_QUIET_MS } from "./FocusLease.ts";
import {
  USER_IDLE_NONE_MS,
  type FrontmostInfo,
  type NativeHands,
  type UserIdle,
} from "./NativeHandsProcess.ts";

class FakeClock {
  t = 10_000;
  private waiters: Array<{ at: number; resolve: () => void }> = [];

  now = (): number => this.t;

  sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      this.waiters.push({ at: this.t + ms, resolve });
    });

  async advance(ms: number, step = 50): Promise<void> {
    const target = this.t + ms;
    while (this.t < target) {
      this.t = Math.min(target, this.t + step);
      for (let i = 0; i < 6; i++) {
        const ready = this.waiters.filter((w) => w.at <= this.t);
        this.waiters = this.waiters.filter((w) => w.at > this.t);
        for (const w of ready) w.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
    }
  }
}

class FakeLeaseHands implements NativeHands {
  ready = true;
  frontApp = "Safari";
  foreignIdleMs = USER_IDLE_NONE_MS;
  focusedApps: string[] = [];

  async request<T = unknown>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    if (op === "frontmost") {
      const info: FrontmostInfo = { app: this.frontApp, pid: 101, window: null };
      return info as T;
    }
    if (op === "user_idle") {
      const idle: UserIdle = {
        keyMs: this.foreignIdleMs,
        clickMs: this.foreignIdleMs,
        scrollMs: this.foreignIdleMs,
        moveMs: this.foreignIdleMs,
        foreignMs: this.foreignIdleMs,
      };
      return idle as T;
    }
    if (op === "focus_app") {
      const name = String(params["name"] ?? "");
      this.focusedApps.push(name);
      this.frontApp = name;
      return {} as T;
    }
    return {} as T;
  }
}

describe("FocusLease", () => {
  it("grants waiting non-priority threads in ascending rank order", async () => {
    const clock = new FakeClock();
    const hands = new FakeLeaseHands();
    const lease = new FocusLease({
      hands,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 100,
    });

    // Holder takes lease
    const first = await lease.acquire("holder", { priority: false, rank: 0 });
    expect(first.ok).toBe(true);

    // Higher rank arrives first, lower rank arrives second
    const order: string[] = [];
    const pSlow = lease
      .acquire("thread-2", { priority: false, rank: 2, timeoutMs: 5_000 })
      .then((r) => {
        if (r.ok) order.push("thread-2");
        return r;
      });
    const pFast = lease
      .acquire("thread-1", { priority: false, rank: 1, timeoutMs: 5_000 })
      .then((r) => {
        if (r.ok) order.push("thread-1");
        return r;
      });

    await clock.advance(100);
    expect(lease.waiting).toEqual(["thread-1", "thread-2"]);

    // Holder releases -> thread-1 (rank 1) must win first
    lease.release("holder", "done");
    await clock.advance(200);
    expect(await pFast).toEqual({ ok: true });
    expect(lease.holder).toBe("thread-1");

    // thread-1 goes idle past LEASE_IDLE_MS -> thread-2 gets it
    await clock.advance(LEASE_IDLE_MS + 200);
    expect(await pSlow).toEqual({ ok: true });
    expect(order).toEqual(["thread-1", "thread-2"]);
  });

  it("enforces MIN_HOLD_MS and never preempts mid-op for priority takers", async () => {
    const clock = new FakeClock();
    const hands = new FakeLeaseHands();
    const lease = new FocusLease({
      hands,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 100,
    });

    expect((await lease.acquire("bg-thread", { priority: false })).ok).toBe(true);
    lease.beginOp("bg-thread");

    let priorityDone = false;
    const pPrio = lease.acquire("interactive", { priority: true, timeoutMs: 5_000 }).then((r) => {
      priorityDone = true;
      return r;
    });

    // Even after MIN_HOLD_MS, bg-thread is mid-op so priority MUST wait
    await clock.advance(MIN_HOLD_MS + 500);
    expect(priorityDone).toBe(false);
    expect(lease.holder).toBe("bg-thread");

    // Once op ends, priority immediately preempts
    lease.endOp("bg-thread");
    await clock.advance(200);
    expect(await pPrio).toEqual({ ok: true });
    expect(lease.holder).toBe("interactive");
  });

  it("respects user hands win (busy) and never re-fronts over a user-switched app", async () => {
    const clock = new FakeClock();
    const hands = new FakeLeaseHands();
    const lease = new FocusLease({
      hands,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 100,
    });

    // User is actively typing (foreignMs < USER_QUIET_MS)
    hands.foreignIdleMs = 200;
    const busyPromise = lease.acquire("thread-a", { priority: false, timeoutMs: 300 });
    await clock.advance(400);
    const busyRes = await busyPromise;
    expect(busyRes.ok).toBe(false);
    if (!busyRes.ok) {
      expect(busyRes.reason).toContain("using the keyboard or mouse");
    }

    // Now user is quiet; thread-a remembers Safari
    hands.foreignIdleMs = USER_QUIET_MS + 500;
    lease.rememberFront("thread-a", "Safari");
    // User manually switches to Terminal (not activated by any lane)
    hands.frontApp = "Terminal";
    const blockedPromise = lease.acquire("thread-a", { priority: false, timeoutMs: 250 });
    await clock.advance(300);
    const blockedRes = await blockedPromise;
    expect(blockedRes.ok).toBe(false);
    expect(hands.focusedApps).toEqual([]);

    // Conversely, if another lane activated Notes, thread-a MAY re-front Safari
    hands.frontApp = "Notes";
    lease.activated("Notes", "thread-b");
    const refrontPromise = lease.acquire("thread-a", { priority: false, timeoutMs: 2_000 });
    await clock.advance(500);
    const refrontRes = await refrontPromise;
    expect(refrontRes).toEqual({ ok: true, refocused: "Safari" });
    expect(hands.focusedApps).toEqual(["Safari"]);
  });

  it("cancelAll immediately releases holder and aborts waiting threads", async () => {
    const clock = new FakeClock();
    const hands = new FakeLeaseHands();
    const lease = new FocusLease({
      hands,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 100,
    });

    await lease.acquire("holder", { priority: false });
    const waiter = lease.acquire("waiter", { priority: false, timeoutMs: 5_000 });
    await clock.advance(100);

    lease.cancelAll("emergency-kill");
    await clock.advance(150);

    expect(lease.holder).toBeUndefined();
    expect(await waiter).toEqual({ ok: false, reason: "cut" });
  });

  it("refuses to steal focus or falsely succeed when user switches to an unactivated app during refront", async () => {
    const clock = new FakeClock();
    const hands = new FakeLeaseHands();
    const lease = new FocusLease({
      hands,
      now: clock.now,
      sleep: clock.sleep,
      pollMs: 100,
    });

    // Thread explicitly targets Safari, but user has manually switched to Terminal (unactivated)
    hands.foreignIdleMs = USER_QUIET_MS + 1_000;
    hands.frontApp = "Terminal";

    const explicitPriority = await lease.acquire("thread-explicit", {
      priority: true,
      app: "Safari",
      timeoutMs: 500,
    });
    expect(explicitPriority.ok).toBe(false);
    if (!explicitPriority.ok) {
      expect(explicitPriority.busy).toBe(true);
      expect(explicitPriority.reason).toContain("Terminal");
    }
    expect(hands.focusedApps).toEqual([]);
    expect(lease.holder).toBeUndefined();

    // Interactive priority command WITHOUT explicit app adopts the user's newly focused app
    // instead of stealing focus back to a stale remembered app
    lease.rememberFront("voice-actor", "Safari");
    hands.frontApp = "Terminal";
    const interactiveRes = await lease.acquire("voice-actor", {
      priority: true,
      timeoutMs: 500,
    });
    expect(interactiveRes).toEqual({ ok: true });
    expect(hands.focusedApps).toEqual([]);
  });
});
