/**
 * DevelopmentWorkspace — Phase 1C workload extension providing isolated Git worktrees,
 * protected-test tamper detection, confined file access, safe worktree checkpoints & rollback,
 * and structured implementation change summaries.
 *
 * Strictly a development-workload extension: generic/research sessions never require or invoke
 * Git or worktree APIs.
 *
 * @module persistent/DevelopmentWorkspace
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { PersistentDevelopmentConfig } from "@alstead/contracts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

async function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  timeoutMs = 20_000,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function isProtectedMatch(relPath: string, protectedPaths: ReadonlyArray<string>): boolean {
  const norm = normalizeRelPath(relPath);
  for (const raw of protectedPaths) {
    const p = normalizeRelPath(raw).replace(/\/+$/, "");
    if (!p) continue;
    if (norm === p || norm.startsWith(`${p}/`)) return true;
  }
  return false;
}

function isTestFilePath(relPath: string): boolean {
  const lower = normalizeRelPath(relPath).toLowerCase();
  return (
    /(?:^|\/)(?:tests?|__tests__)\//.test(lower) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(lower) ||
    /_test\.[a-z0-9]+$/.test(lower)
  );
}

async function listFilesRecursive(dir: string, root: string): Promise<Array<string>> {
  const out: Array<string> = [];
  const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await listFilesRecursive(full, root);
      out.push(...sub);
    } else if (entry.isFile()) {
      out.push(normalizeRelPath(NodePath.relative(root, full)));
    }
  }
  return out;
}

async function sha256File(filePath: string): Promise<string | null> {
  try {
    const buf = await NodeFSP.readFile(filePath);
    return NodeCrypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

/** Captures SHA-256 baseline hashes for all files matching `protectedPaths` inside `worktreePath`. */
export async function snapshotProtectedPathHashes(
  worktreePath: string,
  protectedPaths: ReadonlyArray<string>,
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  if (protectedPaths.length === 0) return hashes;
  const allFiles = await listFilesRecursive(worktreePath, worktreePath);
  for (const rel of allFiles) {
    if (!isProtectedMatch(rel, protectedPaths)) continue;
    const hash = await sha256File(NodePath.join(worktreePath, rel));
    if (hash) hashes[rel] = hash;
  }
  // Also record explicit missing protected file entries if named directly
  for (const raw of protectedPaths) {
    const norm = normalizeRelPath(raw);
    if (norm in hashes) continue;
    const full = NodePath.join(worktreePath, norm);
    const stat = await NodeFSP.stat(full).catch(() => null);
    if (stat?.isFile()) {
      const hash = await sha256File(full);
      if (hash) hashes[norm] = hash;
    }
  }
  return hashes;
}

/**
 * Provisions a completely isolated Git worktree on a dedicated branch (`persistent/<sessionId>`).
 * Never modifies the original repository's working tree, index, or checked-out branch.
 */
export async function provisionIsolatedGitWorktree(input: {
  readonly sessionId: string;
  readonly sourceRepoPath: string;
  readonly baseRef?: string | undefined;
  readonly worktreePath: string;
  readonly worktreeBranch?: string | undefined;
  readonly protectedPaths: ReadonlyArray<string>;
}): Promise<{
  readonly resolvedBaseRef: string;
  readonly baseCommitSha: string;
  readonly worktreePath: string;
  readonly worktreeBranch: string;
  readonly protectedBaselineHashes: Record<string, string>;
}> {
  const resolvedRepo = NodePath.resolve(input.sourceRepoPath);
  const resolvedWorktree = NodePath.resolve(input.worktreePath);
  if (resolvedWorktree === resolvedRepo) {
    throw new Error("Isolated development worktreePath must be distinct from sourceRepoPath.");
  }

  // Confirm valid git repo and resolve baseRef SHA
  const requestedRef = input.baseRef?.trim() || "HEAD";
  const rev = await runGit(resolvedRepo, ["rev-parse", "--verify", requestedRef]);
  const baseCommitSha = rev.stdout.trim();
  const branchName =
    input.worktreeBranch?.trim() || `persistent/${input.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  await NodeFSP.mkdir(NodePath.dirname(resolvedWorktree), { recursive: true });
  // Create isolated worktree on new branch pointing at baseCommitSha
  await runGit(resolvedRepo, [
    "worktree",
    "add",
    "-b",
    branchName,
    resolvedWorktree,
    baseCommitSha,
  ]);

  // If the source repository has gitignored `node_modules` (JS/TS monorepo or package),
  // symlink it into the isolated worktree so ShellVerifier test runners resolve dependencies
  // without polluting `git status` or letting the executor mutate outside the worktree
  // (`resolveWorktreeConfinedPath` still blocks all writes/escapes through symlinks).
  try {
    const topRes = await runGit(resolvedRepo, ["rev-parse", "--show-toplevel"]);
    const sourceTop = NodePath.resolve(topRes.stdout.trim());
    const relDirsToLink = new Set<string>([""]);
    const relSub = normalizeRelPath(NodePath.relative(sourceTop, resolvedRepo));
    if (relSub && !relSub.startsWith("..")) {
      relDirsToLink.add(relSub);
    }
    for (const sub of relDirsToLink) {
      const srcNm = sub
        ? NodePath.join(sourceTop, sub, "node_modules")
        : NodePath.join(sourceTop, "node_modules");
      const dstNm = sub
        ? NodePath.join(resolvedWorktree, sub, "node_modules")
        : NodePath.join(resolvedWorktree, "node_modules");
      const srcStat = await NodeFSP.stat(srcNm).catch(() => null);
      if (!srcStat?.isDirectory()) continue;
      const dstExists = await NodeFSP.lstat(dstNm).catch(() => null);
      if (dstExists) continue;
      const relNm = sub ? `${sub}/node_modules` : "node_modules";
      const ignored = await runGit(resolvedWorktree, ["check-ignore", "-q", relNm]).then(
        () => true,
        () => false,
      );
      if (!ignored) continue;
      await NodeFSP.mkdir(NodePath.dirname(dstNm), { recursive: true });
      await NodeFSP.symlink(srcNm, dstNm, "dir").catch(() => undefined);
    }
  } catch {
    // Non-fatal: repos without node_modules or non-JS repos simply skip symlinking
  }

  const protectedBaselineHashes = await snapshotProtectedPathHashes(
    resolvedWorktree,
    input.protectedPaths,
  );

  return {
    resolvedBaseRef: requestedRef,
    baseCommitSha,
    worktreePath: resolvedWorktree,
    worktreeBranch: branchName,
    protectedBaselineHashes,
  };
}

/**
 * Confines file reads & writes strictly inside the isolated worktree and blocks any write/edit
 * targeting `protectedPaths` or escaping via symlinks / `..`.
 */
export async function resolveWorktreeConfinedPath(input: {
  readonly worktreePath: string;
  readonly relativePath: string;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly writeMode: boolean;
  readonly allowTestFileEdits?: boolean | undefined;
}): Promise<
  | { readonly ok: true; readonly fullPath: string; readonly normalizedRelativePath: string }
  | { readonly ok: false; readonly error: string }
> {
  const rootReal = await NodeFSP.realpath(input.worktreePath).catch(() =>
    NodePath.resolve(input.worktreePath),
  );
  const cleaned = input.relativePath.trim();
  if (!cleaned || cleaned.includes("\0")) {
    return { ok: false, error: "Path cannot be empty or contain null bytes." };
  }
  if (NodePath.isAbsolute(cleaned)) {
    return {
      ok: false,
      error: "Absolute paths are forbidden; pass a relative path inside the worktree.",
    };
  }

  const candidate = NodePath.resolve(rootReal, cleaned);
  const rel = normalizeRelPath(NodePath.relative(rootReal, candidate));
  if (rel.startsWith("..") || rel === ".git" || rel.startsWith(".git/")) {
    return { ok: false, error: `Path "${cleaned}" escapes the isolated development worktree.` };
  }

  // Verify symlink ancestors don't escape worktree
  let checkPath = candidate;
  while (checkPath !== rootReal && checkPath.length > rootReal.length) {
    const exists = await NodeFSP.lstat(checkPath).catch(() => null);
    if (exists) {
      const real = await NodeFSP.realpath(checkPath).catch(() => null);
      if (!real || (real !== rootReal && !real.startsWith(`${rootReal}${NodePath.sep}`))) {
        return { ok: false, error: `Path "${cleaned}" resolves outside the isolated worktree.` };
      }
      break;
    }
    checkPath = NodePath.dirname(checkPath);
  }

  if (input.writeMode) {
    if (isProtectedMatch(rel, input.protectedPaths)) {
      return {
        ok: false,
        error: `Path "${rel}" is a protected verification/test file and cannot be modified by the executor.`,
      };
    }
    if (input.allowTestFileEdits === false && isTestFilePath(rel)) {
      return {
        ok: false,
        error: `Editing test file "${rel}" is disabled by policy (allowTestFileEdits=false). Fix the implementation instead.`,
      };
    }
  }

  return { ok: true, fullPath: candidate, normalizedRelativePath: rel };
}

export interface ProtectedIntegrityReport {
  readonly ok: boolean;
  readonly tamperedProtectedFiles: ReadonlyArray<string>;
  readonly skippedTestViolations: ReadonlyArray<string>;
}

const TEST_SKIP_PATTERN =
  /\b(?:it|test|describe)\.(?:skip|only|todo)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/;

/**
 * Verifies BEFORE running ShellVerifier that:
 * 1. Zero protected baseline files were deleted, renamed, or modified.
 * 2. Zero modified/added test files introduced `.skip` / `.only` / `xit` test-weakening directives.
 */
export async function verifyProtectedPathsIntegrity(input: {
  readonly worktreePath: string;
  readonly protectedBaselineHashes: Readonly<Record<string, string>>;
  readonly allowTestFileEdits?: boolean | undefined;
}): Promise<ProtectedIntegrityReport> {
  const tamperedProtectedFiles: Array<string> = [];
  for (const [rel, expectedHash] of Object.entries(input.protectedBaselineHashes)) {
    const actualHash = await sha256File(NodePath.join(input.worktreePath, rel));
    if (actualHash !== expectedHash) {
      tamperedProtectedFiles.push(
        actualHash === null
          ? `${rel} (deleted or missing)`
          : `${rel} (content modified from protected baseline)`,
      );
    }
  }

  // Scan git diff for newly added skip/only directives in any test file
  const skippedTestViolations: Array<string> = [];
  const statusRes = await runGit(input.worktreePath, ["status", "--porcelain"]).catch(() => ({
    stdout: "",
    stderr: "",
  }));
  const modifiedEntries = statusRes.stdout
    .split(/\r?\n/)
    .filter((l) => l.length >= 4)
    .map((l) => ({
      code: l.slice(0, 2),
      rel: l
        .slice(3)
        .trim()
        .replace(/^"(.*)"$/, "$1"),
    }))
    .filter((e) => e.rel.length > 0);

  for (const { code, rel } of modifiedEntries) {
    if (!isTestFilePath(rel)) continue;
    if (input.allowTestFileEdits === false) {
      tamperedProtectedFiles.push(`${rel} (test file edited while allowTestFileEdits=false)`);
      continue;
    }
    if (code === "??") {
      // Untracked new test file: scan raw file contents directly (git diff does not show untracked files)
      const content = await NodeFSP.readFile(NodePath.join(input.worktreePath, rel), "utf8").catch(
        () => "",
      );
      if (TEST_SKIP_PATTERN.test(content)) {
        skippedTestViolations.push(`${rel} (untracked test file contains skip/only directive)`);
      }
      continue;
    }
    const diffOut = await runGit(input.worktreePath, ["diff", "--unified=0", "--", rel])
      .then((r) => r.stdout)
      .catch(() => "");
    const addedLines = diffOut
      .split(/\r?\n/)
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"));
    if (addedLines.some((l) => TEST_SKIP_PATTERN.test(l))) {
      skippedTestViolations.push(`${rel} (introduced test skip/only directive)`);
    }
  }

  return {
    ok: tamperedProtectedFiles.length === 0 && skippedTestViolations.length === 0,
    tamperedProtectedFiles,
    skippedTestViolations,
  };
}

export interface WorktreeDiffSummary {
  readonly changedFiles: ReadonlyArray<string>;
  readonly proposedTestChanges: ReadonlyArray<string>;
  readonly diffStat: string;
  readonly fullDiff: string;
  readonly headSha: string;
  readonly dirty: boolean;
}

/** Captures full reviewable diff and separates implementation changes from proposed test changes. */
export async function captureWorktreeDiffSummary(
  worktreePath: string,
  baseRef: string,
): Promise<WorktreeDiffSummary> {
  const [statusRes, headRes] = await Promise.all([
    runGit(worktreePath, ["status", "--porcelain"]).catch(() => ({ stdout: "", stderr: "" })),
    runGit(worktreePath, ["rev-parse", "HEAD"]).catch(() => ({ stdout: "", stderr: "" })),
  ]);
  const dirty = statusRes.stdout.trim().length > 0;
  const headSha = headRes.stdout.trim();

  // Compare working tree against baseRef (includes both committed checkpoints and unstaged edits)
  const [namesRes, statRes, diffRes] = await Promise.all([
    runGit(worktreePath, ["diff", "--name-only", baseRef]).catch(() => ({
      stdout: "",
      stderr: "",
    })),
    runGit(worktreePath, ["diff", "--stat", baseRef]).catch(() => ({ stdout: "", stderr: "" })),
    runGit(worktreePath, ["diff", baseRef]).catch(() => ({ stdout: "", stderr: "" })),
  ]);

  const untracked = statusRes.stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith("?? "))
    .map((l) => normalizeRelPath(l.slice(3).trim()))
    .filter(Boolean);

  const trackedChanged = namesRes.stdout
    .split(/\r?\n/)
    .map((l) => normalizeRelPath(l.trim()))
    .filter(Boolean);

  const allChanged = [...new Set([...trackedChanged, ...untracked])].toSorted();
  const proposedTestChanges = allChanged.filter(isTestFilePath);

  return {
    changedFiles: allChanged,
    proposedTestChanges,
    diffStat: statRes.stdout.trim() || "(no tracked diff)",
    fullDiff: diffRes.stdout,
    headSha,
    dirty,
  };
}

/** Creates an isolated Git checkpoint commit inside the worktree if there are pending edits. */
export async function createWorktreeCheckpointCommit(input: {
  readonly worktreePath: string;
  readonly iterationNumber: number;
  readonly summary: string;
}): Promise<string | null> {
  const st = await runGit(input.worktreePath, ["status", "--porcelain"]);
  if (!st.stdout.trim()) return null;
  await runGit(input.worktreePath, ["add", "-A"]);
  const msg = `persistent(checkpoint): iter ${input.iterationNumber} — ${input.summary.slice(0, 72)}`;
  await runGit(input.worktreePath, [
    "-c",
    "user.name=Alstead Persistent Mode",
    "-c",
    "user.email=persistent@alstead.local",
    "commit",
    "--no-verify",
    "-m",
    msg,
  ]);
  const rev = await runGit(input.worktreePath, ["rev-parse", "HEAD"]);
  return rev.stdout.trim();
}

/** Safely rolls back ONLY the isolated worktree to a known checkpoint commit SHA. */
export async function rollbackWorktreeToCheckpoint(input: {
  readonly worktreePath: string;
  readonly sourceRepoPath: string;
  readonly targetCommitSha: string;
}): Promise<void> {
  const wt = NodePath.resolve(input.worktreePath);
  const src = NodePath.resolve(input.sourceRepoPath);
  if (wt === src) {
    throw new Error(
      "Refusing to roll back source repository directly; only isolated worktrees may roll back.",
    );
  }
  await runGit(wt, ["reset", "--hard", input.targetCommitSha]);
  await runGit(wt, ["clean", "-fd"]);
}

/** Writes structured `IMPLEMENTATION_SUMMARY.md` and `CHANGES.diff` to the session artifact directory. */
export async function writeDevelopmentSummaryArtifacts(input: {
  readonly artifactDir: string;
  readonly devConfig: PersistentDevelopmentConfig;
  readonly diff: WorktreeDiffSummary;
  readonly objective: string;
  readonly status: string;
  readonly verificationSummary: string;
}): Promise<void> {
  await NodeFSP.mkdir(input.artifactDir, { recursive: true });
  const implFiles = input.diff.changedFiles.filter(
    (f) => !input.diff.proposedTestChanges.includes(f),
  );
  const lines = [
    "# Implementation Summary",
    "",
    `- **Status:** \`${input.status}\``,
    `- **Objective:** ${input.objective}`,
    `- **Source Repo (Untouched):** \`${input.devConfig.sourceRepoPath}\``,
    `- **Isolated Worktree:** \`${input.devConfig.worktreePath}\``,
    `- **Worktree Branch:** \`${input.devConfig.worktreeBranch}\``,
    `- **Base Ref:** \`${input.devConfig.baseRef}\``,
    `- **Current Worktree HEAD:** \`${input.diff.headSha || "unknown"}\``,
    "",
    "## Verification Results",
    input.verificationSummary || "- Not yet verified.",
    "",
    "## Implementation Files Changed",
    ...(implFiles.length > 0 ? implFiles.map((f) => `- \`${f}\``) : ["- None"]),
    "",
    "## Proposed Test Changes (Separately Reviewable)",
    ...(input.diff.proposedTestChanges.length > 0
      ? input.diff.proposedTestChanges.map((f) => `- \`${f}\``)
      : ["- None"]),
    "",
    "## Git Diff Stat",
    "```text",
    input.diff.diffStat,
    "```",
    "",
  ];
  await Promise.all([
    NodeFSP.writeFile(
      NodePath.join(input.artifactDir, "IMPLEMENTATION_SUMMARY.md"),
      lines.join("\n"),
      "utf8",
    ),
    NodeFSP.writeFile(
      NodePath.join(input.artifactDir, "CHANGES.diff"),
      input.diff.fullDiff || "# No tracked diff\n",
      "utf8",
    ),
  ]);
}
