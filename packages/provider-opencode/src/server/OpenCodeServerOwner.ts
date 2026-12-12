import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

/** A process whose environment key went stale while borrowed: it serves only its borrowers. */
interface RetiredServer {
  readonly scope: Scope.Closeable;
  borrowers: number;
}

/**
 * What a server's environment was built from. A change to `offered` replaces an idle server on its
 * next borrow but leaves a borrowed one shared, so a flapping dependency never multiplies
 * processes. A change to `pinned` also retires a borrowed server, because what it holds is wrong
 * for new borrowers.
 */
export interface EnvironmentKey {
  readonly offered: string;
  readonly pinned: string;
}

interface OpenCodeServerOwnerState {
  server: OpenCodeRuntime.OpenCodeServerProcess | null;
  serverScope: Scope.Closeable | null;
  borrowers: number;
  environmentKey: EnvironmentKey | undefined;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  retired: Map<OpenCodeRuntime.OpenCodeServerProcess, RetiredServer>;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

/**
 * Adjusts `environment` for each server process it starts. It runs in that process's scope, so
 * what it acquires (a gateway credential) lives exactly as long as the process.
 */
export type PrepareEnvironment = (
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<NodeJS.ProcessEnv, never, Scope.Scope>;

/** Owns the lazy local OpenCode server shared by one provider instance. */
export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly prepareEnvironment?: PrepareEnvironment;
  /**
   * Read on every borrow and compared with what the server started with ({@link EnvironmentKey}).
   * A retired server is not closed under its borrowers: it keeps serving them and closes when the
   * last of them releases it, while new borrowers get a new server.
   */
  readonly environmentKey?: Effect.Effect<EnvironmentKey>;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    server: null,
    serverScope: null,
    borrowers: 0,
    environmentKey: undefined,
    idleCloseFiber: null,
    retired: new Map(),
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (
    expected?: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    if (expected !== undefined && state.server !== expected) {
      return;
    }
    const scope = state.serverScope;
    state.server = null;
    state.serverScope = null;
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const closeRetired = Effect.fn("OpenCodeServerOwner.closeRetired")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    const retired = state.retired.get(server);
    if (retired === undefined) return;
    state.retired.delete(server);
    yield* Scope.close(retired.scope, Exit.void).pipe(Effect.ignore);
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          yield* closeRetired(server);
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer(server);
      }),
    );
  });

  const acquireServer = mutex.withPermit(
    Effect.gen(function* () {
      yield* cancelIdleClose();
      const environmentKey =
        input.environmentKey === undefined ? undefined : yield* input.environmentKey;
      if (state.server !== null) {
        const running = yield* state.server.isRunning;
        const busy = state.borrowers > 0;
        const pinnedChanged = environmentKey?.pinned !== state.environmentKey?.pinned;
        const offeredChanged = environmentKey?.offered !== state.environmentKey?.offered;
        // A busy server keeps its stale offer until it goes idle, then the next borrow replaces it.
        if (running && !pinnedChanged && (busy || !offeredChanged)) {
          state.borrowers += 1;
          return state.server;
        }
        if (running && busy && state.serverScope !== null) {
          // Its borrowers keep the environment they started with; new ones get the new one.
          state.retired.set(state.server, { scope: state.serverScope, borrowers: state.borrowers });
          state.server = null;
          state.serverScope = null;
          state.borrowers = 0;
        } else {
          yield* closeServer(state.server);
        }
      }

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const serverScope = yield* Scope.make();
          const started = yield* Effect.exit(
            restore(
              Effect.gen(function* () {
                const environment =
                  input.prepareEnvironment === undefined || input.environment === undefined
                    ? input.environment
                    : yield* input.prepareEnvironment(input.environment);
                return yield* runtime.startOpenCodeServerProcess({
                  binaryPath: input.binaryPath,
                  directory: input.directory,
                  ...(input.serverPassword !== undefined
                    ? { serverPassword: input.serverPassword }
                    : {}),
                  ...(environment ? { environment } : {}),
                  ...(input.verify ? { verify: input.verify } : {}),
                });
              }).pipe(Effect.provideService(Scope.Scope, serverScope)),
            ),
          );
          if (Exit.isFailure(started)) {
            yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
            return yield* Effect.failCause(started.cause);
          }

          const server = started.value;
          state.server = server;
          state.serverScope = serverScope;
          state.borrowers = 1;
          state.environmentKey = environmentKey;
          yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
          return server;
        }),
      );
    }),
  );

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          // A retired server is never lent again, so its last borrower closes it.
          const retired = state.retired.get(server);
          if (retired !== undefined && --retired.borrowers <= 0) {
            yield* closeRetired(server);
          }
          return;
        }
        state.borrowers = Math.max(0, state.borrowers - 1);
        if (state.borrowers > 0) {
          return;
        }
        yield* cancelIdleClose();
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.server !== server || state.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* closeServer(server);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeServer();
        for (const server of state.retired.keys()) {
          yield* closeRetired(server);
        }
      }),
    ),
  );

  return OpenCodeServerOwner.of({
    withServer: (use) =>
      Effect.uninterruptibleMask((restore) =>
        restore(acquireServer).pipe(
          Effect.flatMap((server) =>
            restore(use(server)).pipe(Effect.ensuring(releaseServer(server))),
          ),
        ),
      ),
  });
});

/** @public Service construction is part of the canonical Effect module API. */
export const layer = (input: Parameters<typeof make>[0]) =>
  Layer.effect(OpenCodeServerOwner, make(input));
