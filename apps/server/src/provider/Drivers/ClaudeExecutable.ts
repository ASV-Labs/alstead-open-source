// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@alstead/shared/HostProcess";
import { SpawnExecutableResolution } from "@alstead/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Windows launcher-script extensions that Node cannot spawn without a shell
 * (`spawn EINVAL` since Node 20.12) and that the Claude Agent SDK therefore
 * cannot use as `pathToClaudeCodeExecutable`.
 */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

/**
 * Whether `filePath` names a Windows launcher script that the Claude Agent SDK
 * cannot spawn directly as `pathToClaudeCodeExecutable`.
 */
export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * Entry points of the npm `@anthropic-ai/claude-code` package relative to the
 * global `node_modules` directory that sits next to the npm launcher shim.
 * Newer package versions ship a native `bin/claude.exe`; older versions only
 * ship `cli.js`, which the SDK runs with a JavaScript runtime.
 */
const NPM_PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
] as const;

export type ExecutableFileCheck = (filePath: string) => boolean;

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Injectable file-existence check so tests can run against a fake filesystem. */
export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFile,
  },
);

/**
 * Resolves the configured Claude binary path into a value the Claude Agent
 * SDK can spawn directly via `pathToClaudeCodeExecutable`.
 *
 * The SDK spawns the given path without a shell and without Windows PATH /
 * PATHEXT resolution, so a bare command name like `claude` fails with
 * "native binary not found" and an npm `claude.cmd` shim fails with
 * `spawn EINVAL`. CLI probes avoid this via `resolveSpawnCommand`, which can
 * fall back to `shell: true`; the SDK offers no such escape hatch.
 *
 * On Windows this resolves the command against PATH/PATHEXT and, when the
 * result is an npm launcher shim, follows it to the real package entry
 * (`bin/claude.exe`, or `cli.js` for older package versions). On other
 * platforms the configured value is returned unchanged.
 */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      return binaryPath;
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    const isFile = yield* ClaudeExecutableFileCheck;
    const homeDir = yield* HostProcess.HomeDirectory;
    let resolved = resolveExecutable(binaryPath, platform, environment) ?? binaryPath;

    // If a bare `"claude"` / `"claude.exe"` was not on PATH, probe standard Windows user install paths.
    if (
      (resolved === "claude" || resolved.toLowerCase() === "claude.exe") &&
      !NodePath.win32.isAbsolute(resolved)
    ) {
      const offPathCandidates = [
        NodePath.win32.join(homeDir, ".local", "bin", "claude.exe"),
        NodePath.win32.join(homeDir, ".claude", "local", "claude.exe"),
      ];
      for (const candidate of offPathCandidates) {
        if (isFile(candidate)) {
          return candidate;
        }
      }
    }

    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (!WINDOWS_SHIM_EXTENSIONS.has(extension)) {
      return resolved;
    }

    const shimDirectory = NodePath.win32.dirname(resolved);
    for (const entrySegments of NPM_PACKAGE_ENTRY_CANDIDATES) {
      const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
      if (isFile(candidate)) {
        return candidate;
      }
    }

    // Parse pnpm/yarn/scoop/npm `.cmd`/`.bat` shims to extract the real `.exe` or `cli.js` target.
    try {
      const shimText = NodeFS.readFileSync(resolved, "utf8");
      const targetMatch =
        /(?:%~dp0|%dp0%)[\\/]([^\r\n"']+(?:claude\.exe|cli\.js))/i.exec(shimText) ??
        /["']([A-Za-z]:\\[^\r\n"']+(?:claude\.exe|cli\.js))["']/i.exec(shimText);
      const rawTarget = targetMatch?.[1]?.trim();
      if (rawTarget) {
        const candidate = NodePath.win32.isAbsolute(rawTarget)
          ? rawTarget
          : NodePath.win32.resolve(shimDirectory, rawTarget.replace(/\//g, "\\"));
        if (isFile(candidate)) {
          return candidate;
        }
      }
    } catch {
      // ignore unreadable or synthetic test shim files
    }

    // Final fallback: check native user install location before returning an unspawnable `.cmd`.
    for (const fallback of [
      NodePath.win32.join(homeDir, ".local", "bin", "claude.exe"),
      NodePath.win32.join(homeDir, ".claude", "local", "claude.exe"),
    ]) {
      if (isFile(fallback)) {
        return fallback;
      }
    }

    yield* Effect.logWarning(
      "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
      { binaryPath, resolvedShimPath: resolved },
    );
    return binaryPath;
  },
);
