import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const wallClock = Clock.Clock.defaultValue();
const withWallClock = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, wallClock);

/**
 * Signals a POSIX process group this server spawned, as `process.kill(-pid)`.
 *
 * `kill(0)` signals this server's own group and `kill(-1)` every process the
 * user owns, and a fake spawner in tests reports pid 1. So a pid of 0 or 1, or
 * one that is not an integer, fails with ESRCH like a group that has already
 * exited, and callers keep their existing handling.
 */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`kill ESRCH: not a spawned process group (${pid})`), {
      code: "ESRCH",
    });
  }
  process.kill(-pid, signal);
}

export interface TerminateSpawnedProcessGroupInput {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  /** Returns true once the spawned leader process is known to have exited. */
  readonly hasExited: () => Effect.Effect<boolean>;
  /** Completes when the spawned leader process exits. */
  readonly waitForExit?: Effect.Effect<void> | undefined;
  /** Grace period between SIGTERM and SIGKILL on POSIX. Defaults to 1 second. */
  readonly grace?: Duration.Input | undefined;
  /** Fallback direct child kill (used on Windows fallback or synthetic test pids <= 1). */
  readonly fallbackKill: (signal?: NodeJS.Signals) => Effect.Effect<void>;
  /** Spawner used to invoke `taskkill /PID <pid> /T /F` on Windows. */
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"] | undefined;
  /** Injectable signaler for deterministic unit testing. */
  readonly signalGroup?: ((pid: number, signal: NodeJS.Signals | 0) => void) | undefined;
  /**
   * When true, probe the detached POSIX process group `-pid` with signal `0`
   * even after the leader has exited so live orphaned grandchildren are still
   * reaped, while skipping signaling once the group itself has drained (`ESRCH`).
   */
  readonly reapOrphanedGroup?: boolean | undefined;
  /**
   * Use the wall clock for the SIGTERM->SIGKILL grace wait so OS teardown never
   * stalls under `TestClock`. Set `false` in unit tests that drive grace via `TestClock`.
   */
  readonly useWallClock?: boolean | undefined;
}

function runWindowsTaskkill(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  pid: number,
): Effect.Effect<void> {
  return Effect.scoped(
    Effect.gen(function* () {
      const killer = yield* spawner.spawn(
        ChildProcess.make("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
        }),
      );
      yield* killer.exitCode;
    }),
  ).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid, Effect.ignore);
}

function trySignalProcessGroup(
  signalGroup: (pid: number, signal: NodeJS.Signals | 0) => void,
  pid: number,
  signal: NodeJS.Signals | 0,
): "signaled" | "esrch" | "error" {
  try {
    signalGroup(pid, signal);
    return "signaled";
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    return code === "ESRCH" ? "esrch" : "error";
  }
}

/**
 * Terminates a spawned process and its descendants cleanly without PID-recycle
 * hazards:
 * - Never signals a process group if `hasExited()` is already true unless
 *   `reapOrphanedGroup` is enabled and a `signal 0` probe confirms the detached
 *   POSIX group `-pid` still has live members (POSIX forbids PID/PGID recycling
 *   while any member remains in the group).
 * - On Windows, runs `taskkill /PID <pid> /T /F` (plus fallback kill).
 * - On POSIX, sends `SIGTERM` to `-pid`, waits up to `grace` for exit, re-checks
 *   liveness, and escalates to `SIGKILL` on `-pid` only if still alive.
 */
export const terminateSpawnedProcessGroup = Effect.fn("terminateSpawnedProcessGroup")(function* (
  input: TerminateSpawnedProcessGroupInput,
): Effect.fn.Return<void> {
  const pid = input.pid;
  const hasRealPid = Number.isSafeInteger(pid) && pid > 1;
  const signalGroup = input.signalGroup ?? signalProcessGroup;
  const reapOrphanedGroup = input.reapOrphanedGroup === true;

  const leaderExitedInitially = yield* input.hasExited();
  if (leaderExitedInitially) {
    if (!reapOrphanedGroup || input.platform === "win32" || !hasRealPid) {
      return;
    }
    // Probe whether any orphaned descendants are still members of PGID `pid`.
    // POSIX guarantees PID `pid` cannot be recycled while PGID `pid` is non-empty.
    if (trySignalProcessGroup(signalGroup, pid, 0) === "esrch") {
      return;
    }
  }

  if (input.platform === "win32") {
    if (hasRealPid && input.spawner !== undefined) {
      yield* runWindowsTaskkill(input.spawner, pid);
      if (yield* input.hasExited()) {
        return;
      }
    }
    yield* input.fallbackKill("SIGKILL").pipe(Effect.ignore);
    return;
  }

  if (!hasRealPid) {
    yield* input.fallbackKill("SIGTERM").pipe(Effect.ignore);
    return;
  }

  const termStatus = trySignalProcessGroup(signalGroup, pid, "SIGTERM");
  if (termStatus === "esrch") {
    return;
  }
  if (termStatus === "error") {
    if (!leaderExitedInitially) {
      yield* input.fallbackKill("SIGTERM").pipe(Effect.ignore);
    }
    return;
  }

  const grace = Duration.fromInputUnsafe(input.grace ?? "1 second");
  if (Duration.toMillis(grace) > 0) {
    const sleep =
      input.useWallClock === false ? Effect.sleep(grace) : withWallClock(Effect.sleep(grace));
    if (input.waitForExit !== undefined && !leaderExitedInitially) {
      yield* Effect.raceFirst(input.waitForExit.pipe(Effect.ignore), sleep).pipe(Effect.ignore);
      // If the leader exited before the grace elapsed and we are reaping orphaned
      // descendants, check whether the group already drained; if not, wait out the
      // grace window before escalating to SIGKILL.
      if (reapOrphanedGroup && (yield* input.hasExited())) {
        if (trySignalProcessGroup(signalGroup, pid, 0) === "esrch") {
          return;
        }
        yield* sleep;
      }
    } else {
      yield* sleep;
    }
  }

  // Re-check exit/group liveness before escalating to SIGKILL to eliminate PID-recycle hazards.
  if (yield* input.hasExited()) {
    if (!reapOrphanedGroup) {
      return;
    }
    if (trySignalProcessGroup(signalGroup, pid, 0) === "esrch") {
      return;
    }
  }

  trySignalProcessGroup(signalGroup, pid, "SIGKILL");
});
