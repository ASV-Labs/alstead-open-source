// @effect-diagnostics nodeBuiltinImport:off
import * as NodeEvents from "node:events";
import type * as NodeChildProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  NativeHandsProcess,
  NativeRequestError,
  TYPE_CANCEL_SIGNAL,
} from "./NativeHandsProcess.ts";

class FakeChildProcess extends NodeEvents.EventEmitter {
  pid = 42424;
  exitCode: number | null = null;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  writtenLines: string[] = [];
  stdout = new NodeEvents.EventEmitter();
  stderr = new NodeEvents.EventEmitter();
  stdin = {
    ended: false,
    write: (line: string, cb?: (err?: Error | null) => void) => {
      this.writtenLines.push(line);
      cb?.(null);
      return true;
    },
    end: () => {
      this.stdin.ended = true;
    },
  };

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    this.exitCode = 1;
    return true;
  }

  emitSpawn(): void {
    this.emit("spawn");
  }

  emitResponse(id: string, result: unknown): void {
    this.stdout.emit("data", Buffer.from(`${JSON.stringify({ id, ok: true, result })}\n`, "utf8"));
  }
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("NativeHandsProcess", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends SIGURG on cancelPending when only a type op is in flight without killing the helper", async () => {
    const child = new FakeChildProcess();
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        queueMicrotask(() => child.emitSpawn());
        return child as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    const p = proc.request("type", { text: "hello world" }, 5_000);
    await flushMicrotasks();

    expect(proc.pendingCount).toBe(1);
    const cancelled = proc.cancelPending("user_stop");
    expect(cancelled).toBe(1);
    expect(killSpy).toHaveBeenCalledWith(child.pid, TYPE_CANCEL_SIGNAL);
    expect(child.killedSignals).toEqual([]);
    expect(proc.ready).toBe(true);

    await expect(p).rejects.toMatchObject({
      detail: { code: "cancelled", message: "user_stop" },
    });
  });

  it("force-kills/recycles child immediately on cancelPending when non-type hardware ops are in flight", async () => {
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        const c = new FakeChildProcess();
        c.pid = 50_000 + children.length;
        children.push(c);
        queueMicrotask(() => c.emitSpawn());
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    const dragPromise = proc.request(
      "drag",
      { from: { x: 0, y: 0 }, to: { x: 500, y: 500 } },
      5_000,
    );
    await flushMicrotasks();

    expect(children).toHaveLength(1);
    const firstChild = children[0]!;
    const cancelled = proc.cancelPending("emergency_kill");
    expect(cancelled).toBe(1);
    expect(firstChild.killedSignals).toEqual(["SIGKILL"]);
    expect(proc.ready).toBe(false);

    await expect(dragPromise).rejects.toMatchObject({
      detail: { code: "cancelled", message: "emergency_kill" },
    });

    // Next request spawns a fresh helper cleanly!
    const nextPromise = proc.request<{ ok: boolean }>("frontmost", {}, 5_000);
    await flushMicrotasks();
    expect(children).toHaveLength(2);
    const secondChild = children[1]!;
    const parsed = JSON.parse(secondChild.writtenLines[0]!) as { id: string };
    secondChild.emitResponse(parsed.id, { ok: true });
    await expect(nextPromise).resolves.toEqual({ ok: true });
  });

  it("recycles a wedged serial child helper on request timeout and recovers on the next request", async () => {
    vi.useFakeTimers();
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        const c = new FakeChildProcess();
        c.pid = 60_000 + children.length;
        children.push(c);
        queueMicrotask(() => c.emitSpawn());
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    // Queue two requests on the serial helper: first hangs and times out
    const p1 = proc.request("browser_js", { script: "while(true){}" }, 1_000);
    await vi.advanceTimersByTimeAsync(1);
    const p2 = proc.request("frontmost", {}, 5_000);
    // Attach catch handlers immediately so Vitest never sees an unhandled rejection
    const r1 = p1.catch((err) => err);
    const r2 = p2.catch((err) => err);

    await vi.advanceTimersByTimeAsync(1_000);
    const err1 = await r1;
    const err2 = await r2;

    expect(err1).toBeInstanceOf(NativeRequestError);
    expect((err1 as NativeRequestError).detail.code).toBe("timeout");
    expect(err2).toBeInstanceOf(NativeRequestError);
    expect((err2 as NativeRequestError).detail.code).toBe("unavailable");
    expect(children[0]!.killedSignals).toEqual(["SIGKILL"]);
    expect(proc.ready).toBe(false);

    // Subsequent request spawns a fresh healthy helper
    const p3 = proc.request<{ app: string }>("frontmost", {}, 2_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    const req3 = JSON.parse(children[1]!.writtenLines[0]!) as { id: string };
    children[1]!.emitResponse(req3.id, { app: "Safari" });
    await expect(p3).resolves.toEqual({ app: "Safari" });
  });

  it("clears this.child on spawn error so subsequent requests can respawn cleanly", async () => {
    let attempt = 0;
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        attempt += 1;
        const c = new FakeChildProcess();
        children.push(c);
        if (attempt === 1) {
          queueMicrotask(() => c.emit("error", new Error("ENOENT helper missing")));
        } else {
          queueMicrotask(() => c.emitSpawn());
        }
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    await expect(proc.request("frontmost")).rejects.toMatchObject({
      detail: { code: "unavailable", message: "ENOENT helper missing" },
    });
    expect(proc.ready).toBe(false);

    const p2 = proc.request<{ app: string }>("frontmost");
    await flushMicrotasks();
    const req = JSON.parse(children[1]!.writtenLines[0]!) as { id: string };
    children[1]!.emitResponse(req.id, { app: "Notes" });
    await expect(p2).resolves.toEqual({ app: "Notes" });
  });

  it("fails pending requests and recycles child on LineSplitter overflow", async () => {
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      maxLineBytes: 128,
      spawnImpl: (() => {
        const c = new FakeChildProcess();
        c.pid = 70_000 + children.length;
        children.push(c);
        queueMicrotask(() => c.emitSpawn());
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    const p1 = proc.request("ax_tree", {}, 5_000);
    await flushMicrotasks();

    // Emit >128 bytes without a newline -> LineSplitter throws
    children[0]!.stdout.emit("data", Buffer.from("x".repeat(256), "utf8"));

    await expect(p1).rejects.toMatchObject({
      detail: { code: "internal" },
    });
    expect(children[0]!.killedSignals).toEqual(["SIGKILL"]);
    expect(proc.ready).toBe(false);

    // Respawns cleanly on next call
    const p2 = proc.request<{ ok: boolean }>("frontmost", {}, 5_000);
    await flushMicrotasks();
    expect(children).toHaveLength(2);
    const req = JSON.parse(children[1]!.writtenLines[0]!) as { id: string };
    children[1]!.emitResponse(req.id, { ok: true });
    await expect(p2).resolves.toEqual({ ok: true });
  });

  it("guards cancelPending against a concurrent ensure() spawn so cancelled requests never write to stdin", async () => {
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        const c = new FakeChildProcess();
        c.pid = 71_000 + children.length;
        children.push(c);
        // Deliberately do NOT emit spawn yet — leave ensure() mid-spawn
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    const p1 = proc.request("click", { x: 100, y: 100 }, 5_000);
    const caught = p1.catch((err) => err);
    await flushMicrotasks(2);
    expect(children).toHaveLength(1);

    // Cancel BEFORE the child finishes spawning!
    proc.cancelPending();

    // Now the child finishes spawning: p1 must have aborted via cancelEpoch and written NOTHING to stdin.
    children[0]!.emitSpawn();
    await flushMicrotasks();

    const err = await caught;
    expect(err).toBeInstanceOf(NativeRequestError);
    expect((err as NativeRequestError).detail.code).toBe("cancelled");
    expect(children[0]!.writtenLines).toHaveLength(0);
  });

  it("escalates wedged type op from SIGURG to SIGKILL recycle if helper fails to acknowledge within grace window", async () => {
    vi.useFakeTimers();
    const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const children: FakeChildProcess[] = [];
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      typeCancelGraceMs: 250,
      spawnImpl: (() => {
        const c = new FakeChildProcess();
        c.pid = 72_000 + children.length;
        children.push(c);
        queueMicrotask(() => c.emitSpawn());
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    const pType = proc.request("type", { text: "stuck typing" }, 10_000);
    const caught = pType.catch((err) => err);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0]!.writtenLines).toHaveLength(1);

    // Cancel sends SIGURG via process.kill first (not SIGKILL yet)
    proc.cancelPending();
    expect(processKillSpy).toHaveBeenCalledWith(72_000, "SIGURG");
    expect(children[0]!.killedSignals).toEqual([]);

    // Helper ignores SIGURG and never replies — after grace window, escalates to SIGKILL recycle
    await vi.advanceTimersByTimeAsync(260);
    expect(children[0]!.killedSignals).toEqual(["SIGKILL"]);
    expect(proc.ready).toBe(false);

    const err = await caught;
    expect(err).toBeInstanceOf(NativeRequestError);
    expect((err as NativeRequestError).detail.code).toBe("cancelled");
  });

  it("recovers cleanly when stop() or pre-spawn exit happens during ensure() without deadlocking", async () => {
    const children: FakeChildProcess[] = [];
    let attempt = 0;
    const proc = new NativeHandsProcess({
      assumeAvailable: true,
      spawnImpl: (() => {
        attempt += 1;
        const c = new FakeChildProcess();
        c.pid = 73_000 + attempt;
        children.push(c);
        if (attempt === 2) {
          // Child #2 crashes with exit(1) BEFORE emitting "spawn"
          queueMicrotask(() => c.emit("exit", 1, null));
        } else if (attempt === 3) {
          // Child #3 spawns normally
          queueMicrotask(() => c.emitSpawn());
        }
        return c as unknown as NodeChildProcess.ChildProcess;
      }) as typeof NodeChildProcess.spawn,
    });

    // Attempt 1: stop() called mid-spawn before "spawn" fires -> MUST reject immediately, not hang!
    const p1 = proc.request("frontmost", {}, 5_000);
    const r1 = p1.catch((err) => err);
    await flushMicrotasks(2);
    proc.stop();
    const err1 = await r1;
    expect(err1).toBeInstanceOf(NativeRequestError);
    expect((err1 as NativeRequestError).detail.code).toBe("unavailable");

    // Attempt 2: child exits with code 1 BEFORE emitting "spawn" -> MUST reject, not deadlock!
    await expect(proc.request("frontmost", {}, 5_000)).rejects.toMatchObject({
      detail: { code: "unavailable" },
    });

    // Attempt 3: next request spawns fresh child #3 and succeeds cleanly!
    const p3 = proc.request<{ app: string }>("frontmost", {}, 5_000);
    await flushMicrotasks();
    expect(children).toHaveLength(3);
    const req3 = JSON.parse(children[2]!.writtenLines[0]!) as { id: string };
    children[2]!.emitResponse(req3.id, { app: "Notes" });
    await expect(p3).resolves.toEqual({ app: "Notes" });
  });
});
