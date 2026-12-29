import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@alstead/shared/HostProcess";
import { CommandAvailability, WindowsShellEnvironment } from "@alstead/shared/shell";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Observe the existing synchronous shell probe without launching the user's login shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import { assert, it, vi } from "vite-plus/test";

import { WorkshopHomeConfig, fixPath, hydratePosixHome, resolveBaseDir } from "./os-jank.ts";

vi.mock("node:child_process", { spy: true });

it("hydrates HOME for minimal service environments from the user account", () => {
  const env: NodeJS.ProcessEnv = {};

  hydratePosixHome(env);

  assert.equal(env.HOME, NodeOS.userInfo().homedir);
});

it("hydrates HOME independently of a blank process HOME", () => {
  const originalHome = process.env.HOME;
  const env: NodeJS.ProcessEnv = { HOME: " " };

  try {
    process.env.HOME = " ";
    hydratePosixHome(env);
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
  }

  assert.equal(env.HOME, NodeOS.userInfo().homedir);
});

it("preserves an explicitly configured HOME", () => {
  const env: NodeJS.ProcessEnv = { HOME: "/custom/home" };

  hydratePosixHome(env, () => {
    throw new Error("HOME lookup should not run");
  });

  assert.equal(env.HOME, "/custom/home");
});

effectIt.effect.each(["darwin", "linux"] as const)(
  "keeps the prepared PATH and still hydrates HOME on %s",
  (platform) =>
    Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(NodeChildProcess, "execFileSync")),
      (probe) =>
        Effect.gen(function* () {
          probe.mockImplementation(() => {
            throw new Error("The prepared environment must not launch another shell");
          });
          const env: NodeJS.ProcessEnv = { PATH: "/prepared/bin:/usr/bin" };

          yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provide(NodeServices.layer),
          );

          assert.equal(probe.mock.calls.length, 0);
          assert.equal(env.PATH, "/prepared/bin:/usr/bin");
          assert.equal(env.HOME, NodeOS.userInfo().homedir);
        }),
      (probe) => Effect.sync(() => probe.mockRestore()),
    ),
);

effectIt.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue("__ALSTEAD_ENV_PATH_START__\n/opt/tools/bin\n__ALSTEAD_ENV_PATH_END__\n"),
    ),
    (probe) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(probe.mock.calls.length, 1);
        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("repairs Windows PATH even when the desktop marks it prepared", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
    const commands: string[] = [];

    yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => ({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, (command) =>
        Effect.sync(() => {
          commands.push(command);
          return true;
        }),
      ),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(commands, ["node"]);
    assert.equal(env.PATH, "C:\\Tools;C:\\Windows");
  }),
);

effectIt.describe("resolveBaseDir", () => {
  const inHome = <A, E, R>(home: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(HostProcess.HomeDirectory, home));

  effectIt.effect("keeps using an existing ~/.haven when nothing names a home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "workshop-home-legacy-" });
      yield* fs.makeDirectory(path.join(home, ".haven"));

      assert.equal(yield* inHome(home, resolveBaseDir(undefined)), path.join(home, ".haven"));
      assert.isFalse(yield* fs.exists(path.join(home, ".alstead")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("uses ~/.alstead/workshop for a new install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "workshop-home-new-" });

      assert.equal(
        yield* inHome(home, resolveBaseDir("  ")),
        path.join(home, ".alstead", "workshop"),
      );
      // Resolving never creates or touches either directory.
      assert.isFalse(yield* fs.exists(path.join(home, ".alstead")));
      assert.isFalse(yield* fs.exists(path.join(home, ".haven")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("prefers an explicit directory over an existing ~/.haven", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "workshop-home-explicit-" });
      yield* fs.makeDirectory(path.join(home, ".haven"));

      assert.equal(
        yield* inHome(home, resolveBaseDir("~/custom-home")),
        path.join(home, "custom-home"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("prefers populated ~/.alstead/workshop/userdata over an empty ~/.haven", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "workshop-home-shadow-" });
      yield* fs.makeDirectory(path.join(home, ".haven"));
      yield* fs.makeDirectory(path.join(home, ".alstead", "workshop", "userdata"), {
        recursive: true,
      });

      assert.equal(
        yield* inHome(home, resolveBaseDir(undefined)),
        path.join(home, ".alstead", "workshop"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "logs loudly and fails instead of silently falling back when probing ~/.haven errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const warnings: string[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") {
            warnings.push(String(message));
          }
        });
        const home = "/tmp/fake-home-io-error";
        const legacyPath = path.join(home, ".haven");
        const failingFs: FileSystem.FileSystem = {
          ...fs,
          exists: (target) =>
            target === legacyPath
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                    pathOrDescriptor: target,
                  }),
                )
              : fs.exists(target),
        };

        const exit = yield* inHome(home, resolveBaseDir(undefined)).pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
          Effect.provide(Logger.layer([logger])),
          Effect.exit,
        );
        assert.equal(exit._tag, "Failure");
        assert.isTrue(warnings.some((msg) => msg.includes("refusing silent fallback")));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

effectIt.describe("WorkshopHomeConfig", () => {
  const read = (env: Record<string, string>) =>
    Effect.gen(function* () {
      return yield* WorkshopHomeConfig;
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

  effectIt.effect("reads ALSTEAD_WORKSHOP_HOME, then HAVEN_HOME, then ALSTEAD_HOME", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* read({
          ALSTEAD_WORKSHOP_HOME: "/data/workshop",
          HAVEN_HOME: "/data/haven",
          ALSTEAD_HOME: "/data/t3",
        }),
        "/data/workshop",
      );
      assert.equal(
        yield* read({ HAVEN_HOME: "/data/haven", ALSTEAD_HOME: "/data/t3" }),
        "/data/haven",
      );
      assert.equal(yield* read({ ALSTEAD_HOME: "/data/t3" }), "/data/t3");
    }),
  );

  effectIt.effect("skips blank values and is undefined when none is set", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* read({ ALSTEAD_WORKSHOP_HOME: "  ", HAVEN_HOME: " /data/haven " }),
        "/data/haven",
      );
      assert.isUndefined(yield* read({}));
    }),
  );
});
