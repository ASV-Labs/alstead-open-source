/**
 * Local-first deterministic Security Scan & Patchline Advisory service.
 *
 * Scans staged/working-tree changes or full projects using Workshop's built-in deterministic
 * rules (leaked secrets, sensitive files, static security regressions, AI-agent prompt-injection /
 * workflow hazards) plus optional ASV Labs Patchline advisories without ever transmitting raw
 * secrets or source code. External `gitleaks` is never executed during scans; `gitleaksAvailable`
 * is host-PATH capability metadata only.
 *
 * @module security/SecurityScanService
 */
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDateInEffect:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  SecurityScanError,
  type SecurityScanAllowlistFindingInput,
  type SecurityScanAllowlistFindingResult,
  type SecurityScanFinding,
  type SecurityScanResult,
  type SecurityScanRunInput,
  type SecurityScanUnstageAndIgnoreInput,
  type SecurityScanUnstageAndIgnoreResult,
} from "@alstead/contracts";
import {
  extractPackageJsonDependencies,
  matchPatchlineAdvisories,
  matchPatchlineHardeningChecks,
  parseSecurityIgnoreFile,
  scanFileContent,
  scanSensitiveFilePath,
  sortSecurityFindings,
  summarizeSecurityFindings,
  type DeclaredPackageDependency,
} from "@alstead/shared/securityScan";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { PatchlineClient } from "./PatchlineClient.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const isSecurityScanError = Schema.is(SecurityScanError);

const IGNORE_FILE_NAME = ".alstead-security-ignore";
const MAX_PROJECT_FILES = 2500;
const MAX_FILE_BYTES = 512 * 1024;
const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  "target",
  ".repos",
  "coverage",
  ".cache",
  ".venv",
  "__pycache__",
]);

export interface SecurityScanServiceShape {
  readonly run: (
    input: SecurityScanRunInput,
  ) => Effect.Effect<SecurityScanResult, SecurityScanError>;
  readonly unstageAndIgnore: (
    input: SecurityScanUnstageAndIgnoreInput,
  ) => Effect.Effect<SecurityScanUnstageAndIgnoreResult, SecurityScanError>;
  readonly allowlistFinding: (
    input: SecurityScanAllowlistFindingInput,
  ) => Effect.Effect<SecurityScanAllowlistFindingResult, SecurityScanError>;
}

export class SecurityScanService extends Context.Service<
  SecurityScanService,
  SecurityScanServiceShape
>()("@alstead/server/security/SecurityScanService") {}

async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
    });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * Host-CLI capability probe only (cached once per service). `SecurityScanService.run` executes
 * exclusively Workshop's built-in deterministic rules and never invokes `gitleaks` as a scanner.
 */
async function isGitleaksInstalled(): Promise<boolean> {
  try {
    await execFileAsync("gitleaks", ["version"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function hasGitMetadataPathSegment(candidatePath: string): boolean {
  return candidatePath
    .split(/[\\/]+/)
    .some((segment) => segment.length > 0 && segment.toLowerCase() === ".git");
}

export async function isCwdWithinAllowedRoots(
  cwd: string,
  allowedRoots: ReadonlyArray<string>,
): Promise<boolean> {
  if (!cwd || cwd.includes("\0") || allowedRoots.length === 0 || hasGitMetadataPathSegment(cwd)) {
    return false;
  }
  const resolvedTarget = await NodeFSP.realpath(NodePath.resolve(cwd)).catch(() =>
    NodePath.resolve(cwd),
  );
  if (hasGitMetadataPathSegment(resolvedTarget)) return false;
  for (const root of allowedRoots) {
    if (!root || root.includes("\0")) continue;
    const resolvedRoot = await NodeFSP.realpath(NodePath.resolve(root)).catch(() =>
      NodePath.resolve(root),
    );
    if (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(`${resolvedRoot}${NodePath.sep}`)
    ) {
      return true;
    }
  }
  return false;
}

function isPathWithinRealRoot(realRoot: string, realTarget: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${NodePath.sep}`);
}

function confineRelativePath(cwd: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return null;
  const resolvedRoot = NodePath.resolve(cwd);
  const resolvedTarget = NodePath.resolve(resolvedRoot, normalized);
  if (!isPathWithinRealRoot(resolvedRoot, resolvedTarget)) {
    return null;
  }
  return NodePath.relative(resolvedRoot, resolvedTarget).replace(/\\/g, "/");
}

async function resolveConfinedFile(
  realRoot: string,
  relPath: string,
): Promise<{ readonly safeRel: string; readonly realFile: string } | null> {
  const safeRel = confineRelativePath(realRoot, relPath);
  if (!safeRel) return null;
  const segments = safeRel.split("/").filter((segment) => segment.length > 0);
  let current = realRoot;
  for (const segment of segments) {
    current = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(current).catch(() => null);
    if (!stat || stat.isSymbolicLink()) return null;
  }
  const realFile = await NodeFSP.realpath(current).catch(() => null);
  if (!realFile || !isPathWithinRealRoot(realRoot, realFile)) {
    return null;
  }
  return { safeRel, realFile };
}

async function assertWritableTargetConfined(
  realRoot: string,
  absPath: string,
  label: string,
): Promise<void> {
  const relToRoot = NodePath.relative(realRoot, absPath);
  if (
    !relToRoot ||
    relToRoot === "." ||
    relToRoot === ".." ||
    relToRoot.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relToRoot)
  ) {
    throw new SecurityScanError({
      code: "invalid_path",
      message: `Refusing to modify path escaping project root: ${label}`,
    });
  }

  // Reject any symbolic link along parent directories AND on the target itself (including
  // intra-repo symlinks) to prevent symlink redirection and TOCTOU swaps.
  const segments = relToRoot.split(NodePath.sep).filter((segment) => segment.length > 0);
  let current = realRoot;
  for (const segment of segments) {
    current = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(current).catch(() => null);
    if (stat === null) break;
    if (stat.isSymbolicLink()) {
      throw new SecurityScanError({
        code: "invalid_path",
        message: `Refusing to modify symbolic link target: ${label}`,
      });
    }
  }

  const parentReal = await NodeFSP.realpath(NodePath.dirname(absPath)).catch(() => null);
  if (!parentReal || !isPathWithinRealRoot(realRoot, parentReal)) {
    throw new SecurityScanError({
      code: "invalid_path",
      message: `Refusing to modify path escaping project root: ${label}`,
    });
  }
}

async function readTextFileNoFollow(
  absPath: string,
  options: { readonly maxBytes: number; readonly rejectBinary?: boolean },
): Promise<string | null> {
  let handle: NodeFSP.FileHandle | null = null;
  try {
    const flags =
      NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NONBLOCK ?? 0) |
      (NodeFS.constants.O_NOFOLLOW ?? 0);
    handle = await NodeFSP.open(absPath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > options.maxBytes) {
      return null;
    }
    if (stat.size === 0) {
      return options.rejectBinary ? null : "";
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buf, offset, stat.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    if (options.rejectBinary) {
      // Skip binary files (NUL byte in first 4 KB)
      const probeLen = Math.min(slice.length, 4096);
      for (let i = 0; i < probeLen; i += 1) {
        if (slice[i] === 0) return null;
      }
    }
    return slice.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeTextFileNoFollow(
  realRoot: string,
  absPath: string,
  contents: string,
  label: string,
): Promise<void> {
  await assertWritableTargetConfined(realRoot, absPath, label);
  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_CREAT |
    NodeFS.constants.O_TRUNC |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  let handle: NodeFSP.FileHandle | null = null;
  try {
    handle = await NodeFSP.open(absPath, openFlags, 0o644);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new SecurityScanError({
        code: "invalid_path",
        message: `Refusing to write non-regular file: ${label}`,
      });
    }
    const payload = Buffer.from(contents, "utf8");
    let offset = 0;
    while (offset < payload.length) {
      const { bytesWritten } = await handle.write(payload, offset, payload.length - offset, offset);
      offset += bytesWritten;
    }
  } catch (error) {
    if (isSecurityScanError(error)) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      throw new SecurityScanError({
        code: "invalid_path",
        message: `Refusing to write through symbolic link: ${label}`,
      });
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseGitPorcelainZ(stdout: string): string[] {
  const files: string[] = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    // Skip deleted files
    if (status === " D" || status === "D " || status === "DD") continue;
    const filePath = entry.slice(3);
    if (status.startsWith("R") || status.startsWith("C")) {
      // Porcelain -z emits the original path as the next NUL token for renames/copies.
      i += 1;
    }
    if (filePath) files.push(filePath.replace(/\\/g, "/"));
  }
  return [...new Set(files)];
}

async function walkDirectoryFallback(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (results.length >= MAX_PROJECT_FILES) return;
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= MAX_PROJECT_FILES) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        await walk(NodePath.join(dir, entry.name));
      } else if (entry.isFile()) {
        const rel = NodePath.relative(rootDir, NodePath.join(dir, entry.name)).replace(/\\/g, "/");
        results.push(rel);
      }
    }
  }
  await walk(rootDir);
  return results;
}

async function collectFilesToScan(cwd: string, scope: "changes" | "project"): Promise<string[]> {
  if (scope === "changes") {
    const porcelain = await runGit(cwd, ["status", "--porcelain=v1", "-z", "-uall"]);
    if (porcelain !== null) {
      return parseGitPorcelainZ(porcelain).slice(0, MAX_PROJECT_FILES);
    }
  }

  const lsFiles = await runGit(cwd, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  if (lsFiles !== null) {
    return lsFiles
      .split("\0")
      .filter((p) => p.length > 0)
      .map((p) => p.replace(/\\/g, "/"))
      .slice(0, MAX_PROJECT_FILES);
  }

  return walkDirectoryFallback(cwd);
}

async function readTextIfScannable(absPath: string, realRoot: string): Promise<string | null> {
  try {
    const linkStat = await NodeFSP.lstat(absPath);
    if (linkStat.isSymbolicLink()) return null;
    const realFile = await NodeFSP.realpath(absPath);
    if (!isPathWithinRealRoot(realRoot, realFile)) {
      return null;
    }
    return await readTextFileNoFollow(realFile, { maxBytes: MAX_FILE_BYTES, rejectBinary: true });
  } catch {
    return null;
  }
}

async function collectDeclaredDependencies(
  realRoot: string,
  allFilePaths: readonly string[],
): Promise<DeclaredPackageDependency[]> {
  const pkgPaths = new Set<string>(["package.json"]);
  for (const rel of allFilePaths) {
    if (/(^|\/)package\.json$/.test(rel) && rel.split("/").length <= 3) {
      pkgPaths.add(rel);
    }
  }
  const deps: DeclaredPackageDependency[] = [];
  for (const rel of pkgPaths) {
    const confined = await resolveConfinedFile(realRoot, rel);
    if (!confined) continue;
    const text = await readTextIfScannable(confined.realFile, realRoot);
    if (!text) continue;
    deps.push(...extractPackageJsonDependencies(confined.safeRel, text));
  }
  return deps;
}

export function makeSecurityScanService(options?: {
  readonly patchlineClient?: PatchlineClient;
}): SecurityScanServiceShape {
  const patchlineClient = options?.patchlineClient ?? new PatchlineClient();
  let gitleaksCache: boolean | null = null;

  return {
    run: (input) =>
      Effect.tryPromise({
        try: async () => {
          const startedAt = Date.now();
          const cwd = NodePath.resolve(input.cwd);
          const stat = await NodeFSP.stat(cwd).catch(() => null);
          if (!stat || !stat.isDirectory()) {
            throw new SecurityScanError({
              code: "invalid_cwd",
              message: `Project directory does not exist: ${input.cwd}`,
            });
          }
          const realRoot = await NodeFSP.realpath(cwd).catch(() => null);
          if (!realRoot) {
            throw new SecurityScanError({
              code: "invalid_cwd",
              message: `Project directory could not be resolved: ${input.cwd}`,
            });
          }

          const scope = input.scope ?? "changes";
          const includePatchline = input.includePatchline ?? false;
          const includeBuiltInDictionary = input.includeBuiltInDictionary ?? true;
          const customKeywords = input.customKeywords ?? [];

          const confinedIgnoreFile = await resolveConfinedFile(realRoot, IGNORE_FILE_NAME);
          const ignoreRaw = confinedIgnoreFile
            ? ((await readTextFileNoFollow(confinedIgnoreFile.realFile, {
                maxBytes: MAX_FILE_BYTES,
              })) ?? "")
            : "";
          const ignoredFingerprints = parseSecurityIgnoreFile(ignoreRaw);

          const [candidateFiles, gitleaksAvailable] = await Promise.all([
            collectFilesToScan(realRoot, scope),
            gitleaksCache === null
              ? isGitleaksInstalled().then((v) => {
                  gitleaksCache = v;
                  return v;
                })
              : Promise.resolve(gitleaksCache),
          ]);

          const rawFindings: SecurityScanFinding[] = [];
          const confinedCandidatePaths: string[] = [];
          let filesScanned = 0;

          for (const relPath of candidateFiles) {
            const confined = await resolveConfinedFile(realRoot, relPath);
            if (!confined) continue;
            const { safeRel, realFile } = confined;
            if (safeRel === IGNORE_FILE_NAME) continue;
            confinedCandidatePaths.push(safeRel);

            const pathFinding = scanSensitiveFilePath(safeRel);
            if (pathFinding) {
              rawFindings.push(pathFinding);
            }

            const text = await readTextIfScannable(realFile, realRoot);
            if (text !== null) {
              filesScanned += 1;
              rawFindings.push(
                ...scanFileContent(safeRel, text, {
                  includeBuiltInDictionary,
                  customKeywords,
                }),
              );
            }
          }

          let patchlineStatus: SecurityScanResult["patchline"] = {
            enabled: includePatchline,
            source: "disabled",
            advisoriesChecked: 0,
            matchedCount: 0,
            hardeningCount: 0,
            generatedAt: null,
            error: null,
          };

          if (includePatchline) {
            const [deps, feed] = await Promise.all([
              collectDeclaredDependencies(realRoot, confinedCandidatePaths),
              patchlineClient.fetchFeed(),
            ]);
            const advisoryFindings = matchPatchlineAdvisories(deps, feed.index);
            const hardeningFindings =
              scope === "project"
                ? matchPatchlineHardeningChecks(deps, confinedCandidatePaths, feed.hardening)
                : [];
            rawFindings.push(...advisoryFindings, ...hardeningFindings);
            patchlineStatus = {
              enabled: true,
              source: feed.source,
              advisoriesChecked: feed.index.advisories.length,
              matchedCount: advisoryFindings.length,
              hardeningCount: hardeningFindings.length,
              generatedAt: feed.generatedAt,
              error: feed.error,
            };
          }

          let ignoredCount = 0;
          const activeFindings: SecurityScanFinding[] = [];
          for (const finding of rawFindings) {
            if (ignoredFingerprints.has(finding.id)) {
              ignoredCount += 1;
            } else {
              activeFindings.push(finding);
            }
          }

          const sorted = sortSecurityFindings(activeFindings);
          const counts = summarizeSecurityFindings(sorted);

          return {
            cwd,
            scope,
            scannedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - startedAt),
            filesScanned,
            ignoredCount,
            findings: sorted,
            counts,
            // Host-PATH availability metadata only; scans run Workshop's built-in deterministic rules.
            gitleaksAvailable,
            patchline: patchlineStatus,
          } satisfies SecurityScanResult;
        },
        catch: (error) =>
          isSecurityScanError(error)
            ? error
            : new SecurityScanError({
                code: "scan_failed",
                message: error instanceof Error ? error.message : String(error),
              }),
      }),

    unstageAndIgnore: (input) =>
      Effect.tryPromise({
        try: async () => {
          const cwd = NodePath.resolve(input.cwd);
          const realRoot = await NodeFSP.realpath(cwd).catch(() => null);
          if (!realRoot) {
            throw new SecurityScanError({
              code: "invalid_cwd",
              message: `Project directory does not exist: ${input.cwd}`,
            });
          }
          const safeRel = confineRelativePath(realRoot, input.filePath);
          if (!safeRel) {
            throw new SecurityScanError({
              code: "invalid_path",
              message: `Refusing to modify path outside project root: ${input.filePath}`,
            });
          }
          const absTarget = NodePath.resolve(realRoot, safeRel);
          await assertWritableTargetConfined(realRoot, absTarget, input.filePath);

          // Unstage from git index (works whether previously committed or newly staged)
          const resetOut = await runGit(realRoot, ["reset", "HEAD", "--", safeRel]);
          const rmCachedOut =
            resetOut === null
              ? await runGit(realRoot, ["rm", "--cached", "--ignore-unmatch", "--", safeRel])
              : null;
          const unstaged = resetOut !== null || rmCachedOut !== null;

          const gitignorePath = NodePath.join(realRoot, ".gitignore");
          await assertWritableTargetConfined(realRoot, gitignorePath, ".gitignore");
          const existing =
            (await readTextFileNoFollow(gitignorePath, { maxBytes: MAX_FILE_BYTES })) ?? "";
          const lineSet = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
          let addedToGitignore = false;
          if (!lineSet.has(safeRel) && !lineSet.has(`/${safeRel}`)) {
            const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
            const header = existing.includes("# Alstead Security Scan")
              ? ""
              : "# Alstead Security Scan\n";
            await writeTextFileNoFollow(
              realRoot,
              gitignorePath,
              `${existing}${prefix}${header}${safeRel}\n`,
              ".gitignore",
            );
            addedToGitignore = true;
          }

          return {
            filePath: safeRel,
            unstaged,
            addedToGitignore,
          } satisfies SecurityScanUnstageAndIgnoreResult;
        },
        catch: (error) =>
          isSecurityScanError(error)
            ? error
            : new SecurityScanError({
                code: "unstage_failed",
                message: error instanceof Error ? error.message : String(error),
              }),
      }),

    allowlistFinding: (input) =>
      Effect.tryPromise({
        try: async () => {
          const cwd = NodePath.resolve(input.cwd);
          const stat = await NodeFSP.stat(cwd).catch(() => null);
          if (!stat || !stat.isDirectory()) {
            throw new SecurityScanError({
              code: "invalid_cwd",
              message: `Project directory does not exist: ${input.cwd}`,
            });
          }
          const realRoot = await NodeFSP.realpath(cwd).catch(() => null);
          if (!realRoot) {
            throw new SecurityScanError({
              code: "invalid_cwd",
              message: `Project directory could not be resolved: ${input.cwd}`,
            });
          }
          const fingerprint = input.fingerprint.trim();
          if (!fingerprint || /[\r\n]/.test(fingerprint)) {
            throw new SecurityScanError({
              code: "invalid_fingerprint",
              message: "Invalid security finding fingerprint.",
            });
          }

          const ignoreFilePath = NodePath.join(realRoot, IGNORE_FILE_NAME);
          await assertWritableTargetConfined(realRoot, ignoreFilePath, IGNORE_FILE_NAME);
          const existing =
            (await readTextFileNoFollow(ignoreFilePath, { maxBytes: MAX_FILE_BYTES })) ?? "";
          const existingSet = parseSecurityIgnoreFile(existing);
          let added = false;

          if (!existingSet.has(fingerprint)) {
            const note = input.note?.trim().replace(/[\r\n]+/g, " ");
            const entry = note ? `${fingerprint} # ${note}` : fingerprint;
            const header =
              existing.length === 0
                ? "# Alstead Security Scan allowlist (exact finding fingerprints only)\n"
                : existing.endsWith("\n")
                  ? ""
                  : "\n";
            await writeTextFileNoFollow(
              realRoot,
              ignoreFilePath,
              `${existing}${header}${entry}\n`,
              IGNORE_FILE_NAME,
            );
            added = true;
          }

          return {
            fingerprint,
            added,
            ignoreFilePath: IGNORE_FILE_NAME,
          } satisfies SecurityScanAllowlistFindingResult;
        },
        catch: (error) =>
          isSecurityScanError(error)
            ? error
            : new SecurityScanError({
                code: "allowlist_failed",
                message: error instanceof Error ? error.message : String(error),
              }),
      }),
  };
}

export const layer = Layer.sync(SecurityScanService, () => makeSecurityScanService());
