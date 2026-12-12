/**
 * Alstead Workshop's data directory (the "home") under the user's home
 * directory. It is separate from T3 Code's `~/.t3`, which Workshop never
 * writes: `alstead import-t3-state` only reads a copy from it.
 *
 * Resolution, highest precedence first:
 *   1. an explicit `--base-dir` / `--home-dir` flag (handled by each caller);
 *   2. `ALSTEAD_WORKSHOP_HOME`, then `HAVEN_HOME`, then the legacy `T3CODE_HOME`;
 *   3. `~/.haven` when it already exists, so installs from before the rename
 *      keep their data where it is (it is never moved, copied or deleted);
 *   4. otherwise `~/.alstead/workshop`.
 */

/** Environment variable naming the home; outranks the older names below. */
export const ALSTEAD_WORKSHOP_HOME_ENV = "ALSTEAD_WORKSHOP_HOME";
/** The home's environment variable while Workshop was called Haven. Still honoured. */
export const HAVEN_HOME_ENV = "HAVEN_HOME";
/** T3 Code's variable, still honoured (dev-runner and older setups use it). */
export const T3CODE_HOME_ENV = "T3CODE_HOME";

/** Every environment variable that names the home, highest precedence first. */
export const WORKSHOP_HOME_ENV_NAMES = [
  ALSTEAD_WORKSHOP_HOME_ENV,
  HAVEN_HOME_ENV,
  T3CODE_HOME_ENV,
] as const;

/** Where a new install keeps its data, relative to the user's home directory. */
const WORKSHOP_HOME_PATH_SEGMENTS = [".alstead", "workshop"] as const;

/**
 * The home of installs from before the rename. Used instead of
 * `~/.alstead/workshop` whenever it already exists.
 */
const HAVEN_HOME_DIR_NAME = ".haven";

/** T3 Code's data directory, a read-only import source and never a write target. */
export const T3_HOME_DIR_NAME = ".t3";

const nonBlank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

/**
 * The home named by the environment, trimmed, or undefined when no home
 * variable is set to a non-blank value. A blank higher-precedence variable
 * does not hide a lower one.
 */
export function readWorkshopHomeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const name of WORKSHOP_HOME_ENV_NAMES) {
    const value = nonBlank(env[name]);
    if (value !== undefined) return value;
  }
  return undefined;
}

type JoinPath = (first: string, ...segments: string[]) => string;

/** The pre-rename home, `~/.haven`. Check whether it exists before resolving the default. */
export const legacyHavenHomePath = (homeDirectory: string, joinPath: JoinPath): string =>
  joinPath(homeDirectory, HAVEN_HOME_DIR_NAME);

/**
 * The home to use when neither a flag nor the environment names one: the
 * pre-rename `~/.haven` if it exists, otherwise `~/.alstead/workshop`.
 * `legacyHomeExists` is whether `legacyHavenHomePath` exists.
 */
export function resolveDefaultWorkshopHome(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly legacyHomeExists: boolean;
}): string {
  return input.legacyHomeExists
    ? legacyHavenHomePath(input.homeDirectory, input.joinPath)
    : input.joinPath(input.homeDirectory, ...WORKSHOP_HOME_PATH_SEGMENTS);
}
