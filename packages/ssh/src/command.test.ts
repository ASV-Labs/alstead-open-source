import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import {
  baseSshArgs,
  buildSshCommand,
  buildSshHostSpecEffect,
  getLastNonEmptyOutputLine,
  parseSshResolveOutput,
  remoteStateKey,
  resolveSshTarget,
  runSshCommand,
} from "./command.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const encoder = new TextEncoder();

const makeFailedProcess = (input: { readonly stdout: string; readonly stderr?: string }) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeNeverFinishingProcess = () => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user jordan", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "jordan",
          port: 2222,
        },
      );
    }),
  );

  it.effect("builds interactive ssh args without forcing batch mode", () =>
    Effect.sync(() => {
      assert.deepEqual(
        baseSshArgs(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "jordan",
            port: 2222,
          },
          { batchMode: "no" },
        ),
        ["-o", "BatchMode=no", "-o", "ConnectTimeout=10", "-p", "2222"],
      );
    }),
  );

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "jordan",
          port: 2222,
        }),
        "6b17127d3f35f291",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the last non-empty ssh output line", () =>
    Effect.sync(() => {
      assert.equal(
        getLastNonEmptyOutputLine(
          ["Welcome to the host", "", '{"credential":"pairing-token"}', ""].join("\n"),
        ),
        '{"credential":"pairing-token"}',
      );
    }),
  );

  it.effect("includes stdout in non-zero command failures when stderr is empty", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: "Pairing token creation failed\n" })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "jordan",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, "Pairing token creation failed");
        assert.equal(result.failure.stdout, "Pairing token creation failed\n");
        assert.equal(result.failure.stderr, "");
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "jordan",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("fails commands that never finish", () => {
    const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeNeverFinishingProcess()));
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, layerSpawner, TestClock.layer());

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          runSshCommand(
            {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "jordan",
              port: 2222,
            },
            { timeoutMs: 1 },
          ),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "SSH command timed out after 1ms.");
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("places '--' immediately before hostSpec in buildSshCommand and spawned argv", () => {
    const capturedArgs: Array<readonly string[]> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand") {
        capturedArgs.push(command.args);
      }
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    });
    const layerProcess = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "jordan",
      port: 2222,
    };

    return Effect.gen(function* () {
      const built = buildSshCommand(target, {
        batchMode: "yes",
        preHostArgs: ["-G"],
        remoteCommandArgs: ["echo", "ok"],
      });
      const hostIndex = built.indexOf("jordan@devbox");
      assert.isAbove(hostIndex, 0);
      assert.equal(built[hostIndex - 1], "--");
      assert.deepEqual(built.slice(hostIndex), ["jordan@devbox", "echo", "ok"]);

      yield* runSshCommand(target, {
        preHostArgs: ["-G"],
        remoteCommandArgs: ["echo", "ok"],
      });
      assert.lengthOf(capturedArgs, 1);
      const spawned = capturedArgs[0]!;
      const spawnedHostIndex = spawned.indexOf("jordan@devbox");
      assert.isAbove(spawnedHostIndex, 0);
      assert.equal(spawned[spawnedHostIndex - 1], "--");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("rejects option-injection targets such as -oProxyCommand=id", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.die(new Error("spawner must not be invoked for invalid ssh targets")),
    );
    const layerProcess = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const badValues = [
      "-oProxyCommand=id",
      "-oProxyCommand=sh -c id",
      "user@-oProxyCommand=id",
      "ssh://alice@-oProxyCommand=id",
      "devbox -oProxyCommand=id",
      "devbox\n-oProxyCommand=id",
      "devbox\x00evil",
      "devbox\x7fevil",
      "devbox%h",
      "foo;id",
    ];

    return Effect.gen(function* () {
      for (const badPort of [-1, 0, 1.5, 65536, 999999, Number.NaN, Number.POSITIVE_INFINITY]) {
        const target = {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "user",
          port: badPort,
        };
        assert.throws(() => baseSshArgs(target));
        assert.throws(() => buildSshCommand(target));
        const hostSpecFailure = yield* Effect.result(buildSshHostSpecEffect(target));
        assert.isTrue(Result.isFailure(hostSpecFailure));
        if (Result.isFailure(hostSpecFailure)) {
          assert.instanceOf(hostSpecFailure.failure, SshInvalidTargetError);
        }
      }

      for (const bad of badValues) {
        assert.throws(() =>
          buildSshCommand({
            alias: bad,
            hostname: "devbox.example.com",
            username: null,
            port: null,
          }),
        );
        const hostSpecFailure = yield* Effect.result(
          buildSshHostSpecEffect({
            alias: "devbox",
            hostname: "devbox.example.com",
            username: bad,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(hostSpecFailure));
        if (Result.isFailure(hostSpecFailure)) {
          assert.instanceOf(hostSpecFailure.failure, SshInvalidTargetError);
        }

        const resolveFailure = yield* Effect.result(resolveSshTarget(bad));
        assert.isTrue(Result.isFailure(resolveFailure));
        if (Result.isFailure(resolveFailure)) {
          assert.instanceOf(resolveFailure.failure, SshInvalidTargetError);
        }

        const runFailure = yield* Effect.result(
          runSshCommand({
            alias: bad,
            hostname: bad,
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(runFailure));
        if (Result.isFailure(runFailure)) {
          assert.instanceOf(runFailure.failure, SshInvalidTargetError);
        }
      }

      const validTarget = {
        alias: "devbox",
        hostname: "devbox.example.com",
        username: "jordan",
        port: 22,
      };
      // Reject duplicate userinfo when username is also set.
      assert.throws(() =>
        buildSshCommand({
          alias: "alice@devbox",
          hostname: "devbox.example.com",
          username: "jordan",
          port: null,
        }),
      );
      // Allow legitimate -G and -i <path> preHostArgs, reject arbitrary options.
      assert.isArray(
        buildSshCommand(validTarget, { preHostArgs: ["-G", "-i", "/home/jordan/.ssh/id_ed25519"] }),
      );
      for (const badPreHostArgs of [
        ["-oProxyCommand=id"],
        ["-o", "ProxyCommand=id"],
        ["-i"],
        ["-i", ""],
        ["-i", "-oProxyCommand=id"],
        ["-i", "/tmp/key\x7f"],
        ["--"],
      ]) {
        assert.throws(() => buildSshCommand(validTarget, { preHostArgs: badPreHostArgs }));
        const preHostFailure = yield* Effect.result(
          runSshCommand(validTarget, { preHostArgs: badPreHostArgs }),
        );
        assert.isTrue(Result.isFailure(preHostFailure));
        if (Result.isFailure(preHostFailure)) {
          assert.instanceOf(preHostFailure.failure, SshInvalidTargetError);
        }
      }
    }).pipe(Effect.provide(layerProcess));
  });
});
