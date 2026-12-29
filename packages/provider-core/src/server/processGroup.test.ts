// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@alstead/shared/HostProcess";

import { signalProcessGroup, terminateSpawnedProcessGroup } from "./processGroup.ts";

const errorCode = (run: () => void) => {
  try {
    run();
    return undefined;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code;
  }
};

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("signalProcessGroup", () => {
  // Signal 0 only probes, so this is safe to run unguarded: `kill(-1, 0)` and
  // `kill(0, 0)` succeed, which is how a fake spawner's pid 1 became
  // `kill(-1, SIGKILL)` and took down every process the user owned.
  it("never reaches this server's group or every process the user owns", () => {
    for (const pid of [1, 0, -1, Number.NaN, 1.5]) {
      expect(
        errorCode(() => signalProcessGroup(pid, 0)),
        `pid ${pid}`,
      ).toBe("ESRCH");
    }
  });

  it("signals a spawned process group", async () => {
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", "sleep 600 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child.once("exit", (_code, signal) => resolve(signal)),
    );
    const pid = child.pid!;

    expect(errorCode(() => signalProcessGroup(pid, 0))).toBeUndefined();
    signalProcessGroup(pid, "SIGKILL");
    expect(await exited).toBe("SIGKILL");
  });
});

describe("terminateSpawnedProcessGroup", () => {
  it.effect("skips all signals when process has already exited (PID-recycle guard)", () =>
    Effect.gen(function* () {
      const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
      let fallbackCalls = 0;

      yield* terminateSpawnedProcessGroup({
        pid: 4242,
        platform: "linux",
        hasExited: () => Effect.succeed(true),
        fallbackKill: () =>
          Effect.sync(() => {
            fallbackCalls += 1;
          }),
        signalGroup: (pid, signal) => {
          signals.push({ pid, signal });
        },
        useWallClock: false,
      });

      expect(signals).toEqual([]);
      expect(fallbackCalls).toBe(0);
    }),
  );

  it.effect("does not escalate to SIGKILL if process exits during SIGTERM grace window", () =>
    Effect.gen(function* () {
      const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
      let exited = false;
      const exitDeferred = yield* Deferred.make<void>();

      yield* terminateSpawnedProcessGroup({
        pid: 4242,
        platform: "darwin",
        hasExited: () => Effect.sync(() => exited),
        waitForExit: Deferred.await(exitDeferred),
        grace: "1 second",
        fallbackKill: () => Effect.void,
        signalGroup: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM") {
            exited = true;
            Deferred.doneUnsafe(exitDeferred, Exit.void);
          }
        },
        useWallClock: false,
      });

      expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
    }),
  );

  it.effect("escalates to SIGKILL after grace period when process ignores SIGTERM", () =>
    Effect.gen(function* () {
      const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
      const exitDeferred = yield* Deferred.make<void>();

      const fiber = yield* terminateSpawnedProcessGroup({
        pid: 4242,
        platform: "linux",
        hasExited: () => Effect.succeed(false),
        waitForExit: Deferred.await(exitDeferred),
        grace: "500 millis",
        fallbackKill: () => Effect.void,
        signalGroup: (pid, signal) => {
          signals.push({ pid, signal });
        },
        useWallClock: false,
      }).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);

      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(fiber);

      expect(signals).toEqual([
        { pid: 4242, signal: "SIGTERM" },
        { pid: 4242, signal: "SIGKILL" },
      ]);
    }),
  );

  it.effect("uses taskkill /PID <pid> /T /F on Windows", () =>
    Effect.gen(function* () {
      const spawned: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      let exited = false;
      const spawner = ChildProcessSpawner.make((command) => {
        const raw = command as unknown as { command: string; args: ReadonlyArray<string> };
        spawned.push({ command: raw.command, args: raw.args });
        exited = true;
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(99),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });

      yield* terminateSpawnedProcessGroup({
        pid: 4242,
        platform: "win32",
        hasExited: () => Effect.sync(() => exited),
        fallbackKill: () => Effect.void,
        spawner,
      });

      expect(spawned).toEqual([{ command: "taskkill", args: ["/PID", "4242", "/T", "/F"] }]);
    }),
  );

  it.effect(
    "reaps orphaned grandchildren in a live detached process group after leader exit when reapOrphanedGroup is true",
    () =>
      Effect.gen(function* () {
        const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
        let groupAlive = true;

        const fiber = yield* terminateSpawnedProcessGroup({
          pid: 4242,
          platform: "linux",
          hasExited: () => Effect.succeed(true),
          reapOrphanedGroup: true,
          grace: "250 millis",
          fallbackKill: () => Effect.void,
          signalGroup: (pid, signal) => {
            signals.push({ pid, signal });
            if (signal === "SIGKILL") {
              groupAlive = false;
            }
            if (signal === 0 && !groupAlive) {
              throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
            }
          },
          useWallClock: false,
        }).pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        expect(signals).toEqual([
          { pid: 4242, signal: 0 },
          { pid: 4242, signal: "SIGTERM" },
        ]);

        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(fiber);

        expect(signals).toEqual([
          { pid: 4242, signal: 0 },
          { pid: 4242, signal: "SIGTERM" },
          { pid: 4242, signal: 0 },
          { pid: 4242, signal: "SIGKILL" },
        ]);
      }),
  );

  it.effect(
    "skips signaling when leader exited and detached process group already drained (ESRCH)",
    () =>
      Effect.gen(function* () {
        const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];

        yield* terminateSpawnedProcessGroup({
          pid: 4242,
          platform: "linux",
          hasExited: () => Effect.succeed(true),
          reapOrphanedGroup: true,
          grace: "250 millis",
          fallbackKill: () => Effect.void,
          signalGroup: (pid, signal) => {
            signals.push({ pid, signal });
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          },
          useWallClock: false,
        });

        expect(signals).toEqual([{ pid: 4242, signal: 0 }]);
      }),
  );
});
