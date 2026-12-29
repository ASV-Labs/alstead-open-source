import * as HostProcess from "@alstead/shared/HostProcess";
import {
  listLoginShellCandidates,
  mergePathEntries,
  readPathFromLoginShell,
  readPathFromLaunchctl,
  resolveWindowsEnvironment,
} from "@alstead/shared/shell";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";
import {
  WORKSHOP_HOME_ENV_NAMES,
  legacyHavenHomePath,
  resolveDefaultWorkshopHome,
} from "@alstead/shared/havenHome";

function logPathHydrationWarning(message: string, error?: unknown): void {
  process.stderr.write(
    `[server] ${message} ${error instanceof Error ? error.message : (error ?? "")}\n`,
  );
}

function hydratePosixPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  let shellPath: string | undefined;
  for (const shell of listLoginShellCandidates(platform, env.SHELL)) {
    try {
      shellPath = readPathFromLoginShell(shell);
    } catch (error) {
      logPathHydrationWarning(`Failed to read PATH from login shell ${shell}.`, error);
    }

    if (shellPath) break;
  }

  const launchctlPath = platform === "darwin" && !shellPath ? readPathFromLaunchctl() : undefined;
  const mergedPath = mergePathEntries(shellPath ?? launchctlPath, env.PATH, platform);
  if (mergedPath) {
    env.PATH = mergedPath;
  }
}

export function hydratePosixHome(
  env: NodeJS.ProcessEnv,
  resolveHomeDir = () => NodeOS.userInfo().homedir,
): void {
  if ((env.HOME?.trim() ?? "").length > 0) return;

  const homeDir = resolveHomeDir();
  if (homeDir.length > 0) {
    env.HOME = homeDir;
  }
}

export const fixPath = Effect.fn("fixPath")(function* (options?: {
  readonly shellEnvironmentPrepared?: boolean | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  if (platform === "win32") {
    const repairedEnvironment = yield* resolveWindowsEnvironment(env).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
          return {} as Partial<NodeJS.ProcessEnv>;
        }),
      ),
    );
    for (const [key, value] of Object.entries(repairedEnvironment)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    return;
  }

  if (platform !== "darwin" && platform !== "linux") return;

  yield* Effect.sync(() => hydratePosixHome(env)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate HOME from the user account.", defect);
      }),
    ),
  );
  if (options?.shellEnvironmentPrepared === true) return;
  yield* Effect.sync(() => hydratePosixPath(env, platform)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
      }),
    ),
  );
});

export const expandHomePath = Effect.fn(function* (input: string) {
  const { join } = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(home, input.slice(2));
  }
  return input;
});

/**
 * The home named by the environment: `ALSTEAD_WORKSHOP_HOME`, then
 * `HAVEN_HOME`, then the legacy `ALSTEAD_HOME`, skipping blank values. Undefined
 * when none is set, so the caller falls back to `resolveBaseDir(undefined)`.
 */
export const WorkshopHomeConfig = Config.all(
  WORKSHOP_HOME_ENV_NAMES.map((name) => Config.String(name).pipe(Config.option)),
).pipe(
  Config.map((values) =>
    values
      .map((value) => Option.getOrUndefined(value)?.trim())
      .find((value): value is string => value !== undefined && value.length > 0),
  ),
);

/**
 * The home directory to use: `raw` (a flag or environment value) when it is
 * set, otherwise `~/.haven` if a pre-rename install left one, otherwise
 * `~/.alstead/workshop`. See `@alstead/shared/havenHome`.
 */
export const resolveBaseDir = Effect.fn(function* (raw: string | undefined) {
  const { resolve } = yield* Path.Path;
  if (!raw || raw.trim().length === 0) {
    return yield* resolveDefaultBaseDirFor(yield* HostProcess.HomeDirectory);
  }
  return resolve(yield* expandHomePath(raw.trim()));
});

/** The default home for the user whose home directory is `homeDirectory`. */
export const resolveDefaultBaseDirFor = Effect.fn(function* (homeDirectory: string) {
  const { join } = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const legacyPath = legacyHavenHomePath(homeDirectory, join);
  const defaultPath = resolveDefaultWorkshopHome({
    homeDirectory,
    joinPath: join,
    legacyHomeExists: false,
  });
  const legacyHomeExists = yield* fileSystem.exists(legacyPath).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to probe legacy home directory; refusing silent fallback", {
        legacyPath,
        error,
      }),
    ),
  );
  if (!legacyHomeExists) {
    return defaultPath;
  }
  const defaultHomeExists = yield* fileSystem.exists(defaultPath).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to probe default workshop home directory", {
        defaultPath,
        error,
      }),
    ),
  );
  if (defaultHomeExists) {
    const legacyHasUserdata = yield* fileSystem.exists(join(legacyPath, "userdata")).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Failed to probe legacy home userdata directory", {
          legacyPath,
          error,
        }),
      ),
    );
    const defaultHasUserdata = yield* fileSystem.exists(join(defaultPath, "userdata")).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Failed to probe default workshop home userdata directory", {
          defaultPath,
          error,
        }),
      ),
    );
    if (!legacyHasUserdata && defaultHasUserdata) {
      yield* Effect.logWarning(
        "Ignoring empty legacy ~/.haven directory because ~/.alstead/workshop/userdata exists",
        { legacyPath, defaultPath },
      );
      return defaultPath;
    }
    if (legacyHasUserdata && defaultHasUserdata) {
      yield* Effect.logWarning(
        "Both legacy ~/.haven/userdata and ~/.alstead/workshop/userdata exist; using legacy ~/.haven",
        { legacyPath, defaultPath },
      );
    }
  }
  return resolveDefaultWorkshopHome({ homeDirectory, joinPath: join, legacyHomeExists: true });
});
