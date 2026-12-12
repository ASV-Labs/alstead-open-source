import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";

const unusedRuntimeMethod = () =>
  Effect.fail(
    new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "unused",
      detail: "unused test method",
    }),
  );

const makeRuntime = Effect.gen(function* () {
  const starts = yield* Ref.make(0);
  const closes = yield* Ref.make(0);
  const failNextStart = yield* Ref.make(false);
  const started = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const environments = yield* Ref.make<ReadonlyArray<NodeJS.ProcessEnv | undefined>>([]);
  const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
    startOpenCodeServerProcess: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(environments, (seen) => [...seen, input.environment]);
        if (yield* Ref.getAndSet(failNextStart, false)) {
          return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: "start failed",
          });
        }
        const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
        yield* Deferred.succeed(started, undefined).pipe(Effect.ignore);
        yield* Effect.addFinalizer(() =>
          Ref.update(closes, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(closed, undefined)),
            Effect.ignore,
          ),
        );
        return {
          url: `http://127.0.0.1:${index}`,
          version: "1.14.19",
          isRunning: Effect.succeed(true),
          exitCode: Effect.never,
        };
      }),
    connectToOpenCodeServer: unusedRuntimeMethod,
    runOpenCodeCommand: unusedRuntimeMethod,
    createOpenCodeSdkClient: () => ({}) as never,
    loadOpenCodeInventory: unusedRuntimeMethod,
    loadOpenCodeSkills: unusedRuntimeMethod,
    loadInventoryFromCli: unusedRuntimeMethod,
    loadSkillsFromCli: unusedRuntimeMethod,
  };
  return { runtime, starts, closes, failNextStart, started, closed, environments };
});

it.effect("shares concurrent borrowers and closes after the idle TTL", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const release = yield* Deferred.make<void>();
    const held = yield* Ref.make(0);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
          environment: { BASE: "1" },
          // Stands in for a gateway credential: held exactly as long as the process.
          prepareEnvironment: (environment) =>
            Effect.acquireRelease(
              Ref.updateAndGet(held, (count) => count + 1),
              () => Ref.update(held, (count) => count - 1),
            ).pipe(Effect.map((token) => ({ ...environment, TOKEN: String(token) }))),
        });
        const useServer = owner.withServer((server) =>
          Deferred.await(release).pipe(Effect.as(server.url)),
        );
        const fibers = yield* Effect.all([useServer, useServer], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(testRuntime.started);
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(fibers)).toEqual(["http://127.0.0.1:1", "http://127.0.0.1:1"]);
        expect(yield* Ref.get(testRuntime.environments)).toEqual([{ BASE: "1", TOKEN: "1" }]);
        expect(yield* Ref.get(held)).toBe(1);
        yield* TestClock.adjust(Duration.seconds(31));
        yield* Deferred.await(testRuntime.closed);
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(held)).toBe(0);
  }).pipe(Effect.provide(TestClock.layer())),
);

const settings = (address: string, watchdog = true) => JSON.stringify({ address, watchdog });

// A linked model server can become ready, or list other models, after the shared process started.
it.effect("replaces an idle process when what the gateway offers changes", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const key = yield* Ref.make({ offered: "models:a", pinned: settings("localhost") });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
          environmentKey: Ref.get(key),
        });
        const url = owner.withServer((server) => Effect.succeed(server.url));
        expect(yield* url).toBe("http://127.0.0.1:1");
        // No change, no restart.
        expect(yield* url).toBe("http://127.0.0.1:1");
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);
        yield* Ref.update(key, (current) => ({ ...current, offered: "models:a,b" }));
        expect(yield* url).toBe("http://127.0.0.1:2");
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(2);
    expect(yield* Ref.get(testRuntime.closes)).toBe(2);
  }).pipe(Effect.provide(TestClock.layer())),
);

// A flapping server must not start a process per flap while sessions stay open.
it.effect("keeps sharing a busy process while its server goes down and comes back", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const up = { offered: "managed:rtx", pinned: settings("localhost") };
    const key = yield* Ref.make(up);
    const running = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
          environmentKey: Ref.get(key),
        });
        const url = owner.withServer((server) => Effect.succeed(server.url));
        const session = yield* owner
          .withServer((server) =>
            Deferred.succeed(running, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as(server.url),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(running);

        yield* Ref.set(key, { ...up, offered: "unmanaged:not ready" });
        expect(yield* url).toBe("http://127.0.0.1:1");
        yield* Ref.set(key, up);
        expect(yield* url).toBe("http://127.0.0.1:1");
        yield* Ref.set(key, { ...up, offered: "unmanaged:not ready" });
        expect(yield* url).toBe("http://127.0.0.1:1");
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);

        // Once idle, the stale offer replaces it on the next borrow, as before.
        yield* Deferred.succeed(finish, undefined);
        expect(yield* Fiber.join(session)).toBe("http://127.0.0.1:1");
        expect(yield* url).toBe("http://127.0.0.1:2");
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(2);
    expect(yield* Ref.get(testRuntime.closes)).toBe(2);
  }).pipe(Effect.provide(TestClock.layer())),
);

// A model server's settings changed while a session was using the shared process.
it.effect("retires a busy process when its pinned settings change, without interrupting it", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const key = yield* Ref.make({ offered: "managed:rtx", pinned: settings("localhost") });
    // Stands in for the instance credential each process holds.
    const held = yield* Ref.make<ReadonlyArray<string>>([]);
    const sessions = [0, 1].map(() => ({
      running: Deferred.makeUnsafe<void>(),
      finish: Deferred.makeUnsafe<void>(),
    }));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
          environment: {},
          prepareEnvironment: (environment) =>
            Effect.acquireRelease(
              Ref.get(key).pipe(
                Effect.map(({ pinned }) => pinned),
                Effect.tap((pinned) => Ref.update(held, (all) => [...all, pinned])),
              ),
              (pinned) => Ref.update(held, (all) => all.filter((each) => each !== pinned)),
            ).pipe(Effect.map((pinned) => ({ ...environment, PINNED: pinned }))),
          environmentKey: Ref.get(key),
        });
        const url = owner.withServer((server) => Effect.succeed(server.url));
        const startSession = (index: number) =>
          owner
            .withServer((server) =>
              Deferred.succeed(sessions[index]!.running, undefined).pipe(
                Effect.andThen(Deferred.await(sessions[index]!.finish)),
                Effect.as(server.url),
              ),
            )
            .pipe(Effect.forkChild);

        const first = yield* startSession(0);
        yield* Deferred.await(sessions[0]!.running);
        // The address moved: a new session starts on a fresh process with the new settings...
        yield* Ref.update(key, (current) => ({ ...current, pinned: settings("10.0.0.5") }));
        const second = yield* startSession(1);
        yield* Deferred.await(sessions[1]!.running);
        expect(yield* url).toBe("http://127.0.0.1:2");
        // ...while the running one keeps its process and credential.
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);

        // The watchdog was turned off: the busy second process is retired the same way.
        yield* Ref.update(key, (current) => ({ ...current, pinned: settings("10.0.0.5", false) }));
        expect(yield* url).toBe("http://127.0.0.1:3");
        expect(yield* Ref.get(testRuntime.environments)).toEqual([
          { PINNED: settings("localhost") },
          { PINNED: settings("10.0.0.5") },
          { PINNED: settings("10.0.0.5", false) },
        ]);
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);

        // Each retired process closes, and its credential goes, once its last session ends.
        yield* Deferred.succeed(sessions[0]!.finish, undefined);
        expect(yield* Fiber.join(first)).toBe("http://127.0.0.1:1");
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
        yield* Deferred.succeed(sessions[1]!.finish, undefined);
        expect(yield* Fiber.join(second)).toBe("http://127.0.0.1:2");
        expect(yield* Ref.get(testRuntime.closes)).toBe(2);
        expect(yield* Ref.get(held)).toEqual([settings("10.0.0.5", false)]);
        expect(yield* url).toBe("http://127.0.0.1:3");
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(3);
    expect(yield* Ref.get(testRuntime.closes)).toBe(3);
    expect(yield* Ref.get(held)).toEqual([]);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("retries a failed start and closes on owner scope shutdown", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    yield* Ref.set(testRuntime.failNextStart, true);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(
          (yield* Effect.exit(owner.withServer((server) => Effect.succeed(server.url))))._tag,
        ).toBe("Failure");
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(1);
    expect(yield* Ref.get(testRuntime.closes)).toBe(1);
  }),
);

it.effect("invalidates an exited process so the next borrower starts a new one", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const processExits: Array<Deferred.Deferred<number>> = [];
    const processClosed = yield* Deferred.make<void>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
          const exitCode = yield* Deferred.make<number>();
          processExits.push(exitCode);
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(processClosed, undefined).pipe(Effect.ignore),
          );
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: Deferred.await(exitCode),
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
      loadInventoryFromCli: unusedRuntimeMethod,
      loadSkillsFromCli: unusedRuntimeMethod,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
        yield* Deferred.succeed(processExits[0]!, 1);
        yield* Deferred.await(processClosed);
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
    expect(yield* Ref.get(starts)).toBe(2);
  }),
);

it.effect("replaces a dead cached process before its exit watcher runs", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const closes = yield* Ref.make(0);
    const processRunning: Array<Ref.Ref<boolean>> = [];
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
          const isRunning = yield* Ref.make(true);
          processRunning.push(isRunning);
          yield* Effect.addFinalizer(() => Ref.update(closes, (count) => count + 1));
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Ref.get(isRunning),
            exitCode: Effect.never,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
      loadInventoryFromCli: unusedRuntimeMethod,
      loadSkillsFromCli: unusedRuntimeMethod,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
        yield* Ref.set(processRunning[0]!, false);

        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        expect(yield* Ref.get(starts)).toBe(2);
        expect(yield* Ref.get(closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("cleans up an interrupted startup and allows a retry", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const firstStartEntered = yield* Deferred.make<void>();
    const firstStartClosed = yield* Deferred.make<void>();
    const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
      startOpenCodeServerProcess: () =>
        Effect.gen(function* () {
          const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
          yield* Effect.addFinalizer(() =>
            index === 1
              ? Deferred.succeed(firstStartClosed, undefined).pipe(Effect.ignore)
              : Effect.void,
          );
          if (index === 1) {
            yield* Deferred.succeed(firstStartEntered, undefined);
            return yield* Effect.never;
          }
          return {
            url: `http://127.0.0.1:${index}`,
            version: "1.14.19",
            isRunning: Effect.succeed(true),
            exitCode: Effect.never,
          };
        }),
      connectToOpenCodeServer: unusedRuntimeMethod,
      runOpenCodeCommand: unusedRuntimeMethod,
      createOpenCodeSdkClient: () => ({}) as never,
      loadOpenCodeInventory: unusedRuntimeMethod,
      loadOpenCodeSkills: unusedRuntimeMethod,
      loadInventoryFromCli: unusedRuntimeMethod,
      loadSkillsFromCli: unusedRuntimeMethod,
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const firstBorrower = yield* owner
          .withServer((server) => Effect.succeed(server.url))
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstStartEntered);
        yield* Fiber.interrupt(firstBorrower);
        yield* Deferred.await(firstStartClosed);
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("releases an interrupted borrower and closes after the idle TTL", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const borrowerEntered = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const borrower = yield* owner
          .withServer(() =>
            Deferred.succeed(borrowerEntered, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(borrowerEntered);
        yield* Fiber.interrupt(borrower);
        yield* TestClock.adjust(Duration.seconds(31));
        yield* Deferred.await(testRuntime.closed);
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);
