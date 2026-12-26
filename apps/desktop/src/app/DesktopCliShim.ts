import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

// A desktop install puts no `alstead` on PATH, so commands the server asks a person
// to run (`sudo alstead browser setup`) had nothing to call. The app keeps a small
// launcher for its bundled CLI in the Workshop home, which is never on PATH and so
// never shadows another `alstead`, and the server names it by absolute path in those
// commands through ALSTEAD_CLI_PATH. An AppImage mounts somewhere new each run,
// so its launcher mounts the AppImage itself instead of pointing into it.
//
// Before the rename the launcher was `<home>/bin/haven`. A `haven` launcher the
// app wrote is kept current alongside `alstead`, so links and scripts that call
// `haven` keep working; the app never creates one.
const { logInfo, logWarning } = makeComponentLogger("desktop-cli-shim");

export const MARKER = "Written by Alstead Workshop: runs the desktop app's bundled alstead CLI.";
/** The marker launchers carried before the rename. */
const LEGACY_MARKER = "Written by Haven: runs the desktop app's bundled haven CLI.";

/** Whether a launcher's content says the app wrote it, under either name. */
export const isAppLauncher = (content: string) =>
  content.includes(MARKER) || content.includes(LEGACY_MARKER);

/** Server entry inside the app, relative to its server root (an asar archive when packaged). */
const SERVER_ENTRY = "apps/server/dist/bin.mjs";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

const MOVED =
  "Alstead Workshop has moved or been removed. Open the app once to update this command.";

export type CliShimTarget =
  | { readonly kind: "appimage"; readonly appImage: string; readonly executableName: string }
  | { readonly kind: "direct"; readonly executable: string; readonly entry: string }
  | { readonly kind: "windows"; readonly executable: string; readonly entry: string };

/**
 * The launcher script. Electron runs the server as plain Node with
 * `ELECTRON_RUN_AS_NODE`, which reads the entry from inside the asar archive.
 * The launcher's own path and the app's Workshop home are written in, so the command
 * the server shows is absolute and `sudo`, which clears the environment, still
 * runs against this install's home.
 */
export const renderCliShim = (input: {
  readonly target: CliShimTarget;
  readonly shimPath: string;
  readonly t3Home: string;
}) => {
  const { target } = input;
  if (target.kind === "windows") {
    const utf8 = [target.executable, target.entry, input.shimPath, input.t3Home].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    const restore = utf8 ? ["chcp %alstead_codepage% >nul"] : [];
    return [
      "@echo off",
      `rem ${MARKER}`,
      // Delayed expansion would rewrite `!name!` in paths and arguments.
      "setlocal EnableExtensions DisableDelayedExpansion",
      // The file is UTF-8. Only a non-ASCII path needs the console switched to
      // UTF-8 to read it; a Ctrl-C that ends the batch skips the restore, so the
      // switch is left out for the common all-ASCII install.
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('chcp') do set "alstead_codepage=%%c"`,
            "chcp 65001 >nul",
          ]
        : []),
      `set "ALSTEAD_CLI_PATH=${cmdText(input.shimPath)}"`,
      `if not defined ALSTEAD_HOME set "ALSTEAD_HOME=${cmdText(input.t3Home)}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
      `if exist ${cmdWord(target.executable)} goto run`,
      ...restore,
      `echo ${MOVED} 1>&2`,
      "exit /b 127",
      ":run",
      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,
      'set "alstead_exit=%ERRORLEVEL%"',
      ...restore,
      "exit /b %alstead_exit%",
      "",
    ].join("\r\n");
  }
  const header = [
    "#!/bin/sh",
    `# ${MARKER}`,
    `export ALSTEAD_CLI_PATH=${shellWord(input.shimPath)}`,
    `home=${shellWord(input.t3Home)}`,
    'export ALSTEAD_HOME="${ALSTEAD_HOME:-$home}"',
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(target.kind === "appimage" ? target.appImage : target.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
  ];
  if (target.kind === "direct") {
    return [...header, `exec "$app" ${shellWord(target.entry)} "$@"`, ""].join("\n");
  }
  const run = (root: string) =>
    `"${root}/${target.executableName}" "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;
  return [
    ...header,
    // Extract-and-run would make the runtime start the app instead of mounting it.
    "unset APPIMAGE_EXTRACT_AND_RUN",
    // The AppImage runtime prints its mount point, then stays mounted until
    // killed. Background jobs ignore Ctrl-C, so the traps unmount it on any exit.
    "work=$(mktemp -d) || exit 1",
    '"$app" --appimage-mount >"$work/mount" 2>/dev/null &',
    "mounter=$!",
    `trap 'kill "$mounter" 2>/dev/null; rm -rf "$work"' EXIT`,
    "trap 'exit 130' INT TERM",
    "mount=",
    'while kill -0 "$mounter" 2>/dev/null; do',
    '  mount=$(head -n 1 "$work/mount")',
    '  [ -d "$mount" ] && break',
    "  mount=",
    "  sleep 0.05",
    "done",
    // Without FUSE the runtime cannot mount (it prints why and exits); extracting the image still works.
    'if [ -z "$mount" ]; then',
    '  (cd "$work" && "$app" --appimage-extract >/dev/null) || { echo "Could not open $app." >&2; exit 1; }',
    '  mount="$work/squashfs-root"',
    "fi",
    run("$mount"),
    "",
  ].join("\n");
};

const launcherAt = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  commandName: string,
) =>
  environment.path.join(
    environment.baseDir,
    "bin",
    environment.platform === "win32" ? `${commandName}.cmd` : commandName,
  );

/** Where the packaged app keeps its launcher: `<home>/bin/alstead`, `alstead.cmd` on Windows. */
export const launcherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  launcherAt(environment, "alstead");

/** The pre-rename launcher, `<home>/bin/haven`, refreshed only where the app already wrote one. */
const legacyLauncherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  launcherAt(environment, "haven");

/**
 * Writes the packaged app's launcher to `<home>/bin` and returns its path
 * for the backend's ALSTEAD_CLI_PATH. Development builds run from a checkout
 * and get none.
 */
export const install = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = launcherPath(environment);
  const entry = path.join(environment.serverRoot, SERVER_ENTRY);
  const target: CliShimTarget = windows
    ? { kind: "windows", executable: process.execPath, entry }
    : Option.match(environment.appImagePath, {
        onSome: (appImage) => ({
          kind: "appimage" as const,
          appImage,
          executableName: path.basename(process.execPath),
        }),
        // macOS and .deb installs live at a fixed path, so the launcher runs the app directly.
        onNone: () => ({ kind: "direct" as const, executable: process.execPath, entry }),
      });
  const content = renderCliShim({ target, shimPath, t3Home: environment.baseDir });

  /** Writes `content` at `target`; false when someone else's file is there. */
  const writeLauncher = (target: string, launcherContent: string) =>
    Effect.gen(function* () {
      const existing = yield* fs.readFileString(target).pipe(Effect.option);
      if (Option.isSome(existing) && !isAppLauncher(existing.value)) {
        // Someone else's file; leave it, and let commands fall back to plain `alstead`.
        yield* logWarning("leaving a launcher the app did not write", { shimPath: target });
        return false;
      }
      if (Option.getOrUndefined(existing) !== launcherContent) {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        // Written beside the launcher and renamed over it, so a running CLI never reads half a file.
        const staging = `${target}.${process.pid}.tmp`;
        yield* fs.writeFileString(staging, launcherContent, { mode: 0o755 });
        yield* fs.rename(staging, target);
        yield* logInfo("installed alstead launcher", { shimPath: target });
      }
      return true;
    });

  return yield* Effect.gen(function* () {
    if (!(yield* writeLauncher(shimPath, content))) return Option.none<string>();
    // Keep a pre-rename `haven` launcher pointing at this app; never create one.
    const legacyPath = legacyLauncherPath(environment);
    const legacy = yield* fs.readFileString(legacyPath).pipe(Effect.option);
    if (Option.isSome(legacy) && isAppLauncher(legacy.value)) {
      yield* writeLauncher(
        legacyPath,
        renderCliShim({ target, shimPath: legacyPath, t3Home: environment.baseDir }),
      ).pipe(
        Effect.catchCause((cause) =>
          logWarning("could not refresh the haven launcher", {
            shimPath: legacyPath,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
    return Option.some(shimPath);
  }).pipe(
    // Best-effort: nothing here may block the backend's start; commands then fall back to plain `alstead`.
    Effect.catchCause((cause) =>
      logWarning("could not install alstead launcher", {
        shimPath,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(Option.none<string>())),
    ),
    Effect.withSpan("desktop.cliShim.install"),
  );
});
