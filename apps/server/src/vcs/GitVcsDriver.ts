// @effect-diagnostics nodeBuiltinImport:off
import * as NodeBuffer from "node:buffer";
import * as NodeFS from "node:fs";

import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import {
  CheckpointRef,
  GitCommandError,
  VcsProcessExitError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsStatusInput,
  type VcsStatusResult,
  type WorktreeSubmodules,
} from "@alstead/contracts";
import {
  makeGitVcsDriverCore,
  PATCH_RENDER_PREFIX_ARGS,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  readonly appendTruncationMarker?: boolean;
  /**
   * With `appendTruncationMarker`, keep invoking the line callbacks after the
   * buffered copy is full. For long-running commands whose output is only
   * consumed through `progress`.
   */
  readonly keepLineCallbacksAfterTruncation?: boolean;
  readonly progress?: ExecuteGitProgress;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface GitStatusDetails {
  isRepo: boolean;
  sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  hasOriginRemote: boolean;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasWorkingTreeChanges: boolean;
  workingTree: VcsStatusResult["workingTree"];
  branchChanges?: VcsStatusResult["branchChanges"];
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitLocalStatusOptions {
  /** Skip revision walks and return zero divergence counts for local-only consumers. */
  readonly includeDivergence?: boolean;
  /** Also read the diff panel's Changes totals. Failures leave them out. */
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusDetails {
  isRepo: boolean;
  defaultBranch: string | null;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitPreparedCommitContext {
  stagedSummary: string;
  stagedPatch: string;
}

export interface ExecuteGitProgress {
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

/**
 * Progress callbacks for `createWorktree`. Git prints `Updating files: 78% (2104/2700)`
 * to stderr during checkout, and `Submodule path 'x': checked out` during
 * submodule init. The tracker uses these to drive the worktree setup card.
 */
export interface CreateWorktreeProgress {
  /**
   * Fires once `git worktree add` has created and registered the directory,
   * before the (possibly long) submodule step. Git refuses an existing path,
   * so a path reported here belongs to this call and is safe to remove on
   * cancel.
   */
  readonly onWorktreeClaimed?: (path: string) => Effect.Effect<void, never>;
  readonly onCheckoutProgress?: (input: {
    percent: number;
    completed: number;
    total: number;
  }) => Effect.Effect<void, never>;
  readonly onSubmodulesStarted?: () => Effect.Effect<void, never>;
  /** Fires when `.gitmodules` exists but the resolved submodule mode is `"none"`. */
  readonly onSubmodulesDisabled?: (input: {
    source: "settings" | "alstead.json";
  }) => Effect.Effect<void, never>;
  readonly onSubmoduleLine?: (line: string) => Effect.Effect<void, never>;
  readonly onSubmodulesFinished?: (input: {
    ok: boolean;
    detail: string | null;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeOptions {
  readonly progress?: CreateWorktreeProgress;
  /**
   * The project-over-environment `worktreeSubmodules` setting. Null (or
   * omitted, for callers without settings access) defers to the checkout's
   * own alstead.json.
   */
  readonly submodules?: WorktreeSubmodules | null;
  /** The `worktreesDirectory` setting, used when the input has no explicit path. */
  readonly worktreesDirectory?: string;
}

export interface GitCommitProgress {
  readonly onOutputLine?: (input: {
    stream: "stdout" | "stderr";
    text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: GitCommitProgress;
  /** Stage the current working tree immediately before committing. */
  readonly stage?: { readonly filePaths?: readonly string[] };
}

export interface GitDeleteLocalBranchInput {
  readonly cwd: string;
  readonly refName: string;
  readonly force?: boolean;
}

export interface GitPushResult {
  status: "pushed" | "skipped_up_to_date";
  branch: string;
  upstreamBranch?: string | undefined;
  setUpstream?: boolean | undefined;
}

export interface GitRangeContext {
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export interface GitRenameBranchInput {
  /** Fail on a name collision instead of appending a numeric suffix. */
  exactName?: boolean;
  cwd: string;
  oldBranch: string;
  newBranch: string;
}

export interface GitRenameBranchResult {
  branch: string;
}

export interface GitFetchPullRequestBranchInput {
  cwd: string;
  prNumber: number;
  branch: string;
}

export interface GitFetchPullRequestHeadCommitInput {
  cwd: string;
  prNumber: number;
}

export interface GitResolveCommitInput {
  cwd: string;
  revision: string;
}

export interface GitResolveCommitResult {
  commitSha: string;
}

export interface GitRefreshCheckedOutBranchInput {
  cwd: string;
  targetCommit: string;
  /**
   * Commit the checkout is allowed to be hard-reset away from: the upstream commit read before
   * the fetch. HEAD sitting there means the checkout holds no work of its own.
   */
  resetWhenHeadCommit?: string | null | undefined;
}

export interface GitRefreshCheckedOutBranchResult {
  headCommit: string;
  moved: boolean;
  onTarget: boolean;
}

export interface GitEnsureRemoteInput {
  cwd: string;
  preferredName: string;
  url: string;
}

export interface GitFetchRemoteBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
}

export interface GitFetchRemoteTrackingBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitFetchRemoteInput {
  cwd: string;
  remoteName: string;
  refName?: string;
}

export interface GitRemoteExistsInput {
  cwd: string;
  remoteName: string;
}

export interface GitRemoteBranchExistsInput extends GitRemoteExistsInput {
  refName: string;
}

export interface GitResolveRemoteTrackingCommitInput {
  cwd: string;
  refName: string;
  fallbackRemoteName: string;
}

export interface GitResolveRemoteTrackingCommitResult {
  commitSha: string;
  remoteRefName: string;
}

export interface GitSetBranchUpstreamInput {
  cwd: string;
  branch: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitRemoteStatusOptions {
  readonly refreshUpstream?: boolean;
}

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
    readonly statusDetails: (cwd: string) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsLocal: (
      cwd: string,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsRemote: (
      cwd: string,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<GitRemoteStatusDetails, GitCommandError>;
    readonly prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
    ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
    readonly commit: (
      cwd: string,
      subject: string,
      body: string,
      options?: GitCommitOptions,
    ) => Effect.Effect<{ commitSha: string }, GitCommandError>;
    readonly pushCurrentBranch: (
      cwd: string,
      fallbackBranch: string | null,
      options?: { readonly remoteName?: string | null },
    ) => Effect.Effect<GitPushResult, GitCommandError>;
    readonly readRangeContext: (
      cwd: string,
      baseRef: string,
    ) => Effect.Effect<GitRangeContext, GitCommandError>;
    readonly getReviewDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, GitCommandError>;
    readonly getReviewDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;
    readonly readConfigValue: (
      cwd: string,
      key: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly fetchPullRequestBranch: (
      input: GitFetchPullRequestBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** Fetches `refs/pull/<n>/head` without writing a branch, for heads that exist nowhere else. */
    readonly fetchPullRequestHeadCommit: (
      input: GitFetchPullRequestHeadCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    readonly resolveCommit: (
      input: GitResolveCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    /** Moves the branch checked out in `cwd` onto `targetCommit`, from inside that worktree. */
    readonly refreshCheckedOutBranch: (
      input: GitRefreshCheckedOutBranchInput,
    ) => Effect.Effect<GitRefreshCheckedOutBranchResult, GitCommandError>;
    readonly ensureRemote: (input: GitEnsureRemoteInput) => Effect.Effect<string, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly fetchRemote: (input: GitFetchRemoteInput) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: GitRemoteExistsInput) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (
      input: GitRemoteBranchExistsInput,
    ) => Effect.Effect<boolean, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (
      input: GitResolveRemoteTrackingCommitInput,
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult, GitCommandError>;
    readonly fetchRemoteBranch: (
      input: GitFetchRemoteBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRemoteTrackingBranch: (
      input: GitFetchRemoteTrackingBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly setBranchUpstream: (
      input: GitSetBranchUpstreamInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** Drops worktree admin entries whose directory is already gone (`git worktree prune`). */
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
    }) => Effect.Effect<void, GitCommandError>;
    /**
     * Absolute paths of every live worktree of the repository at `cwd`, the
     * main checkout included. Worktrees whose directory is gone are left out.
     */
    readonly listWorktreePaths: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly deleteLocalBranch: (
      input: GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly renameBranch: (
      input: GitRenameBranchInput,
    ) => Effect.Effect<GitRenameBranchResult, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly initRepo: (input: VcsInitInput) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
  }
>()("@alstead/server/vcs/GitVcsDriver") {}

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const CHECKPOINT_RECOVERY_MAX_CANDIDATES = 64;
const CHECKPOINT_RECOVERY_TIMEOUT = "5 seconds";
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;
export const CHECKPOINT_MAX_UNTRACKED_FILE_BYTES = 50 * 1024 * 1024;
export const CHECKPOINT_MAX_ARTIFACT_DIR_FILES = 250;
const CHECKPOINT_GUARD_MAX_STAT_FILES = 2_000;
export const CHECKPOINT_ARTIFACT_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  ".next",
  "target",
  "dist",
  "build",
  ".nuxt",
  ".cache",
  "__pycache__",
]);
const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;

function sanitizeCheckpointGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    ...overrides,
  };
}

function isRunawayArtifactDirectoryPath(relativeDirPath: string): boolean {
  const segments = relativeDirPath.replace(/\/+$/u, "").split("/");
  return segments.some((segment) => CHECKPOINT_ARTIFACT_DIR_NAMES.has(segment));
}

const nowFreshness = Effect.fn("GitVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none(),
  };
});

function chunkPathsForGitCheckIgnore(relativePaths: ReadonlyArray<string>): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (chunk.length > 0 && chunkBytes + relativePathBytes > GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

const gitCommand = (
  process: VcsProcess.VcsProcess["Service"],
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly stdin?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly allowNonZeroExit?: boolean;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly outputMode?: VcsProcess.VcsProcessInput["outputMode"];
    readonly appendTruncationMarker?: boolean;
  },
) =>
  process.run({
    operation,
    command: "git",
    args: ["-C", cwd, ...args],
    cwd,
    spawnCwd: globalThis.process.cwd(),
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.allowNonZeroExit !== undefined
      ? { allowNonZeroExit: options.allowNonZeroExit }
      : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options?.outputMode !== undefined ? { outputMode: options.outputMode } : {}),
    ...(options?.appendTruncationMarker !== undefined
      ? { appendTruncationMarker: options.appendTruncationMarker }
      : {}),
  });

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const crypto = yield* Crypto.Crypto;
  const capabilities = {
    kind: "git" as const,
    supportsWorktrees: true,
    supportsBookmarks: false,
    supportsAtomicSnapshot: false,
    supportsPushDefaultRemote: true,
    ignoreClassifier: "native" as const,
  };

  const isInsideWorkTree: VcsDriver.VcsDriver["Service"]["isInsideWorkTree"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.isInsideWorkTree",
      cwd,
      ["rev-parse", "--is-inside-work-tree"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim() === "true"));

  const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) =>
    gitCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.outputMode !== undefined ? { outputMode: input.outputMode } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
    });

  const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
    "detectRepository",
  )(function* (cwd) {
    if (!(yield* isInsideWorkTree(cwd))) {
      return null;
    }

    const root = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository.root", cwd, [
      "rev-parse",
      "--show-toplevel",
    ]);
    const gitCommonDir = yield* gitCommand(
      vcsProcess,
      "GitVcsDriver.detectRepository.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
    ).pipe(Effect.orElseSucceed(() => null));

    return {
      kind: "git" as const,
      rootPath: root.stdout.trim(),
      metadataPath: gitCommonDir?.stdout.trim() || null,
      freshness: yield* nowFreshness(),
    };
  });

  const listWorkspaceFiles: VcsDriver.VcsDriver["Service"]["listWorkspaceFiles"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.listWorkspaceFiles",
      cwd,
      [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.gen(function* () {
              const freshness = yield* nowFreshness();
              return {
                paths: splitNullSeparatedGitStdoutPaths(result),
                truncated: result.stdoutTruncated,
                freshness,
              };
            })
          : Effect.fail(
              new VcsProcessExitError({
                operation: "GitVcsDriver.listWorkspaceFiles",
                command: "git ls-files",
                cwd,
                exitCode: result.exitCode,
                detail: result.stderr.trim() || "git ls-files failed",
              }),
            ),
      ),
    );

  const listRemotes: VcsDriver.VcsDriver["Service"]["listRemotes"] = Effect.fn("listRemotes")(
    function* (cwd) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listRemotes",
          command: "git remote -v",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git remote -v failed",
        });
      }

      const parsed = parseGitRemoteVerboseOutput(result.stdout);
      const remotes = Array.from(parsed.entries()).flatMap(([name, remote]) => {
        if (!remote.url) {
          return [];
        }
        return [
          {
            name,
            url: remote.url,
            pushUrl: remote.pushUrl ? Option.some(remote.pushUrl) : Option.none(),
            isPrimary: name === "origin",
          },
        ];
      });

      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriver["Service"]["filterIgnoredPaths"] = Effect.fn(
    "filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }

    const ignoredPaths = new Set<string>();
    const chunks = chunkPathsForGitCheckIgnore(relativePaths);

    for (const chunk of chunks) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.filterIgnoredPaths",
        cwd,
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "check-ignore", "--no-index", "-z", "--stdin"],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }

      for (const ignoredPath of splitNullSeparatedGitStdoutPaths(result)) {
        ignoredPaths.add(ignoredPath);
      }
    }

    if (ignoredPaths.size === 0) {
      return relativePaths;
    }

    return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriver["Service"]["initRepository"] = (input) =>
    gitCommand(vcsProcess, "GitVcsDriver.initRepository", input.cwd, ["init"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid);

  const resolveHeadCommit = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      env: sanitizeCheckpointGitEnv(),
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const hasHeadCommit = (cwd: string, env?: NodeJS.ProcessEnv) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
      allowNonZeroExit: true,
      env: env ?? sanitizeCheckpointGitEnv(),
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveCheckpointCommit = (cwd: string, checkpointRef: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      env: sanitizeCheckpointGitEnv(),
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const resolveGitCommonDir = (cwd: string) =>
    Effect.gen(function* () {
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
        env: sanitizeCheckpointGitEnv(),
      });
      const gitCommonDir = result.stdout.trim();
      return path.isAbsolute(gitCommonDir) ? gitCommonDir : path.resolve(cwd, gitCommonDir);
    });

  // Git renames loose objects and refs into place without fsync by default, so
  // an unclean restart can leave 0-byte files under refs/t3/** that break every
  // later fetch and push. Checkpoint writes flush before they are published;
  // macOS defaults to writeout-only, which does not reach the disk either.
  const durableWrite = [
    "-c",
    "core.fsync=objects,reference",
    "-c",
    "core.fsyncMethod=fsync",
  ] as const;

  const resolveCommitParent = (cwd: string, commitOid: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCommitParent",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${commitOid}^1`],
      env: sanitizeCheckpointGitEnv(),
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const parent = result.stdout.trim();
        return parent.length > 0 ? parent : null;
      }),
    );

  const isCommitAncestor = (cwd: string, ancestorOid: string, descendantOid: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.isCommitAncestor",
      cwd,
      args: ["merge-base", "--is-ancestor", ancestorOid, descendantOid],
      env: sanitizeCheckpointGitEnv(),
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const CHECKPOINT_MAX_PRE_RESTORE_REFS = 20;

  const readLstat = (targetPath: string) =>
    Effect.tryPromise(() => NodeFS.promises.lstat(targetPath)).pipe(
      Effect.orElseSucceed(() => null),
    );

  const escapeGitCleanExcludePattern = (repoRelativePath: string): string => {
    const trimmed = repoRelativePath.replace(/\/+$/u, "");
    const escaped = trimmed.replace(/[\\*?[\]]/gu, (ch) => `\\${ch}`);
    return `/${escaped}`;
  };

  const directoryExceedsArtifactBudget = (rootDir: string) =>
    Effect.gen(function* () {
      const pending: Array<string> = [rootDir];
      let fileCount = 0;
      let totalBytes = 0;
      while (pending.length > 0) {
        const currentDir = pending.pop()!;
        const entries = yield* fileSystem
          .readDirectory(currentDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        for (const entry of entries) {
          const entryPath = path.join(currentDir, entry);
          // Use lstat so symlinks are never followed (prevents symlink cycles and workspace escapes).
          const stat = yield* readLstat(entryPath);
          if (stat === null || stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) {
            pending.push(entryPath);
            continue;
          }
          if (stat.isFile()) {
            fileCount += 1;
            const size = stat.size;
            if (Number.isFinite(size)) {
              totalBytes += size;
              if (size > CHECKPOINT_MAX_UNTRACKED_FILE_BYTES) {
                return true;
              }
            }
            if (
              fileCount > CHECKPOINT_MAX_ARTIFACT_DIR_FILES ||
              totalBytes > CHECKPOINT_MAX_UNTRACKED_FILE_BYTES
            ) {
              return true;
            }
          }
        }
      }
      return false;
    });

  const parsePorcelainUntrackedPaths = (
    stdout: string,
    truncated: boolean,
  ): ReadonlyArray<string> => {
    const rawEntries = splitNullSeparatedGitStdoutPaths({ stdout, stdoutTruncated: truncated });
    const paths: Array<string> = [];
    for (const entry of rawEntries) {
      if (entry.startsWith("?? ")) {
        const relativePath = entry.slice(3);
        if (relativePath.length > 0) {
          paths.push(relativePath);
        }
      }
    }
    return paths;
  };

  const collectLargeArtifactExclusions = Effect.fn("GitVcsDriver.checkpoints.largeArtifactGuard")(
    function* (cwd: string, commitEnv: NodeJS.ProcessEnv) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      // Use `git status --porcelain=v1 --untracked-files=normal` rather than
      // `ls-files --others` so runaway unignored directories collapse to a
      // single entry in O(1) and nested-repo recovery remains cleanly separated.
      const topUntracked = yield* execute({
        operation,
        cwd,
        args: [
          ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "status",
          "--porcelain=v1",
          "--untracked-files=normal",
          "--no-renames",
          "-z",
          "--",
          ".",
        ],
        env: commitEnv,
        allowNonZeroExit: true,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
      }).pipe(Effect.orElseSucceed(() => null));

      if (topUntracked === null || topUntracked.exitCode !== 0) {
        return {
          pathspecs: [] as ReadonlyArray<string>,
          relativePaths: [] as ReadonlyArray<string>,
        };
      }
      if (topUntracked.stdoutTruncated) {
        yield* Effect.logWarning(
          "Untracked file scan exceeded output limit; evaluating all buffered entries for large artifact exclusions",
          { cwd },
        );
      }

      // Even when truncated, evaluate every complete NUL-terminated entry
      // already buffered rather than failing open and staging runaway artifacts.
      const entries = parsePorcelainUntrackedPaths(
        topUntracked.stdout,
        topUntracked.stdoutTruncated,
      );
      if (entries.length === 0) {
        return {
          pathspecs: [] as ReadonlyArray<string>,
          relativePaths: [] as ReadonlyArray<string>,
        };
      }

      let cachedRepoRoot: string | null | undefined = undefined;
      const resolveDiskPath = (repoRelativePath: string) =>
        Effect.gen(function* () {
          const direct = path.join(cwd, repoRelativePath);
          if ((yield* readLstat(direct)) !== null) {
            return direct;
          }
          if (cachedRepoRoot === undefined) {
            cachedRepoRoot = yield* execute({
              operation,
              cwd,
              args: ["rev-parse", "--show-toplevel"],
              env: commitEnv,
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((res) => (res.exitCode === 0 ? res.stdout.trim() || null : null)),
              Effect.orElseSucceed(() => null),
            );
          }
          return cachedRepoRoot !== null ? path.join(cachedRepoRoot, repoRelativePath) : direct;
        });

      const pathspecs: Array<string> = [];
      const relativePaths: Array<string> = [];
      const excludedSet = new Set<string>();
      const addExclusion = (relPath: string) => {
        if (excludedSet.has(relPath)) return;
        excludedSet.add(relPath);
        relativePaths.push(relPath);
        pathspecs.push(`:(exclude,top,literal)${relPath}`);
      };

      const nonExcludedDirs: Array<string> = [];
      let stattedEntries = 0;

      for (const entry of entries) {
        if (entry.endsWith("/")) {
          if (isRunawayArtifactDirectoryPath(entry)) {
            const diskDir = yield* resolveDiskPath(entry);
            const exceeds = yield* directoryExceedsArtifactBudget(diskDir);
            if (exceeds) {
              addExclusion(entry);
              yield* Effect.logWarning(
                "Skipping unignored runaway artifact directory during checkpoint capture",
                { cwd, entry },
              );
              continue;
            }
          }
          nonExcludedDirs.push(entry);
          continue;
        }
        if (stattedEntries >= CHECKPOINT_GUARD_MAX_STAT_FILES) {
          continue;
        }
        stattedEntries += 1;
        const diskPath = yield* resolveDiskPath(entry);
        const info = yield* readLstat(diskPath);
        if (
          info !== null &&
          !info.isSymbolicLink() &&
          info.isFile() &&
          info.size > CHECKPOINT_MAX_UNTRACKED_FILE_BYTES
        ) {
          addExclusion(entry);
          yield* Effect.logWarning("Skipping oversized untracked file during checkpoint capture", {
            cwd,
            entry,
            sizeBytes: info.size,
          });
        }
      }

      // Walk untracked parent directories with symlink-safe `lstat` so nested
      // runaway artifact directories (e.g. `packages/app/node_modules/`) and
      // >50 MiB files are caught in a bounded pass without invoking an
      // unbounded `--untracked-files=all` scan over millions of files.
      for (const rootRelDir of nonExcludedDirs) {
        if (stattedEntries >= CHECKPOINT_GUARD_MAX_STAT_FILES) break;
        const rootDiskDir = yield* resolveDiskPath(rootRelDir);
        const pending: Array<{ readonly diskDir: string; readonly relPrefix: string }> = [
          { diskDir: rootDiskDir, relPrefix: rootRelDir },
        ];
        while (pending.length > 0 && stattedEntries < CHECKPOINT_GUARD_MAX_STAT_FILES) {
          const current = pending.pop()!;
          const dirEntries = yield* fileSystem
            .readDirectory(current.diskDir)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          for (const name of dirEntries) {
            if (stattedEntries >= CHECKPOINT_GUARD_MAX_STAT_FILES) break;
            stattedEntries += 1;
            const childDiskPath = path.join(current.diskDir, name);
            const childStat = yield* readLstat(childDiskPath);
            if (childStat === null || childStat.isSymbolicLink()) continue;
            if (childStat.isDirectory()) {
              const childRelDir = `${current.relPrefix}${name}/`;
              if (isRunawayArtifactDirectoryPath(childRelDir)) {
                const exceeds = yield* directoryExceedsArtifactBudget(childDiskPath);
                if (exceeds) {
                  addExclusion(childRelDir);
                  yield* Effect.logWarning(
                    "Skipping nested unignored runaway artifact directory during checkpoint capture",
                    { cwd, entry: childRelDir },
                  );
                  continue;
                }
              }
              pending.push({ diskDir: childDiskPath, relPrefix: childRelDir });
              continue;
            }
            if (childStat.isFile() && childStat.size > CHECKPOINT_MAX_UNTRACKED_FILE_BYTES) {
              const childRelFile = `${current.relPrefix}${name}`;
              addExclusion(childRelFile);
              yield* Effect.logWarning(
                "Skipping oversized nested untracked file during checkpoint capture",
                { cwd, entry: childRelFile, sizeBytes: childStat.size },
              );
            }
          }
        }
      }

      return { pathspecs, relativePaths };
    },
  );

  const pruneOldPreRestoreRefs = (cwd: string, cleanGitEnv: NodeJS.ProcessEnv) =>
    Effect.gen(function* () {
      const listed = yield* execute({
        operation: "GitVcsDriver.checkpoints.prunePreRestoreRefs",
        cwd,
        args: [
          "for-each-ref",
          "--sort=-creatordate",
          "--format=%(refname)",
          "refs/alstead/pre-restore/",
        ],
        env: cleanGitEnv,
        allowNonZeroExit: true,
      });
      if (listed.exitCode !== 0) return;
      const refs = listed.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("refs/alstead/pre-restore/"));
      if (refs.length <= CHECKPOINT_MAX_PRE_RESTORE_REFS) return;
      const staleRefs = refs.slice(CHECKPOINT_MAX_PRE_RESTORE_REFS);
      yield* Effect.forEach(
        staleRefs,
        (staleRef) =>
          execute({
            operation: "GitVcsDriver.checkpoints.prunePreRestoreRefs",
            cwd,
            args: ["update-ref", "-d", staleRef],
            env: cleanGitEnv,
            allowNonZeroExit: true,
          }),
        { discard: true },
      );
    }).pipe(Effect.ignore);

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    captureCheckpoint: Effect.fn("GitVcsDriver.checkpoints.captureCheckpoint")(function* (input) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      const indexConfig = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "sparse.expectFilesOutsideOfPatterns=false",
      ];
      const cleanGitEnv = sanitizeCheckpointGitEnv();
      const gitCommonDir = yield* resolveGitCommonDir(input.cwd);
      const indexId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      const tempIndexPath = path.join(gitCommonDir, `t3-checkpoint-index-${indexId}`);
      const commitEnv = sanitizeCheckpointGitEnv({
        GIT_INDEX_FILE: tempIndexPath,
        GIT_AUTHOR_NAME: "Alstead Workshop",
        GIT_AUTHOR_EMAIL: "workshop@localhost",
        GIT_COMMITTER_NAME: "Alstead Workshop",
        GIT_COMMITTER_EMAIL: "workshop@localhost",
      });

      // Forced process termination can leave Git's private index lock behind.
      const cleanupTempIndex = Effect.forEach(
        [tempIndexPath, `${tempIndexPath}.lock`],
        (indexFile) => fileSystem.remove(indexFile, { force: true }).pipe(Effect.ignore),
        { discard: true },
      );

      yield* Effect.gen(function* () {
        const headExists = yield* hasHeadCommit(input.cwd, cleanGitEnv);
        const sparseConfig = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["config", "--bool", "core.sparseCheckout"],
          env: cleanGitEnv,
          allowNonZeroExit: true,
        });
        let sparseCheckout = sparseConfig.stdout.trim() === "true";
        if (sparseCheckout) {
          const help = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["add", "-h"],
            env: cleanGitEnv,
            allowNonZeroExit: true,
          });
          sparseCheckout = /--(?:\[no-\])?sparse\b/.test(`${help.stdout}${help.stderr}`);
        }
        if (headExists) {
          const reusedIndex = yield* Effect.gen(function* () {
            const indexPath = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
              env: cleanGitEnv,
            });
            const { mtime } = yield* fileSystem.stat(indexPath.stdout.trim());
            if (Option.isNone(mtime)) return false;
            // Stay below the source timestamp even if Date rounded up, preserving Git's racy check.
            const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
            if (indexTime <= 0) return false;
            yield* fileSystem.copyFile(indexPath.stdout.trim(), tempIndexPath);
            // Retain stat data only where the copied index already matches HEAD.
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [...indexConfig, "read-tree", "--reset", "HEAD"],
              env: commitEnv,
            });
            // read-tree can rewrite the index, so restore its racy timestamp afterward.
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            let specialFlags = false;
            let recordStart = true;
            let skipped = false;
            let skippedRecord: number[] = [];
            const skippedPaths: string[] = [];
            yield* vcsProcess.run({
              operation,
              command: "git",
              cwd: input.cwd,
              args: [...indexConfig, "ls-files", "--full-name", "--sparse", "-v", "-z"],
              env: commitEnv,
              maxOutputBytes: 4_096,
              outputMode: "truncate",
              // Inspect every tag; retain only skipped file paths for checking sparse rules.
              onStdoutChunk: (chunk) => {
                for (const byte of chunk) {
                  if (recordStart) skipped = byte === 83;
                  if (skipped && sparseCheckout) {
                    if (byte !== 0) skippedRecord.push(byte);
                    else {
                      if (skippedRecord.at(-1) !== 47) {
                        const name = Buffer.from(skippedRecord).subarray(2);
                        if (!NodeBuffer.isUtf8(name)) specialFlags = true;
                        else skippedPaths.push(name.toString("utf8"));
                      }
                      skippedRecord = [];
                    }
                  }
                  if (
                    recordStart &&
                    ((byte >= 97 && byte <= 122) || (!sparseCheckout && byte === 83))
                  ) {
                    specialFlags = true;
                  }
                  recordStart = byte === 0;
                }
              },
            });
            if (skippedPaths.length > 0 && !specialFlags) {
              const selected = yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "sparse-checkout", "check-rules", "-z"],
                stdin: skippedPaths.join("\0") + "\0",
                env: commitEnv,
                maxOutputBytes: 1,
                outputMode: "truncate",
              });
              // Any selected skipped file has a manual flag, not a sparse exclusion.
              specialFlags = selected.stdout.length > 0 || selected.stdoutTruncated;
            }
            // Sparse Git clears skip-worktree for present files. Manual flags still need a reset.
            return !specialFlags;
          }).pipe(Effect.orElseSucceed(() => false));
          if (!reusedIndex) {
            if (sparseCheckout) {
              const cone = yield* execute({
                operation,
                cwd: input.cwd,
                args: ["config", "--bool", "core.sparseCheckoutCone"],
                env: cleanGitEnv,
                allowNonZeroExit: true,
              });
              // Rebuilding a non-cone index loses exclusions; do not publish false deletions.
              if (cone.stdout.trim() !== "true") {
                return yield* new VcsProcessExitError({
                  operation,
                  command: "git read-tree",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Cannot rebuild a checkpoint index for non-cone sparse checkout.",
                });
              }
            }
            yield* cleanupTempIndex;
            yield* execute({
              operation,
              cwd: input.cwd,
              // A fresh sparse index represents excluded directories without marking them deleted.
              args: sparseCheckout
                ? [...indexConfig, "-c", "index.sparse=true", "read-tree", "--reset", "HEAD"]
                : ["read-tree", "HEAD"],
              env: commitEnv,
            });
          }
        }

        const { pathspecs: artifactExclusions } = yield* collectLargeArtifactExclusions(
          input.cwd,
          commitEnv,
        );
        const stageFiles = (exclusions: ReadonlyArray<string>) =>
          execute({
            operation,
            cwd: input.cwd,
            // Preserve absent skipped entries, but capture present nonignored files outside the cone.
            args: [
              ...indexConfig,
              ...durableWrite,
              "add",
              ...(sparseCheckout ? ["--sparse"] : []),
              "-A",
              "--",
              ".",
              ...exclusions,
            ],
            env: commitEnv,
          });
        yield* stageFiles(artifactExclusions).pipe(
          Effect.catchTags({
            VcsProcessExitError: (error) =>
              Effect.gen(function* () {
                // Git cannot stage an embedded repository until it has a commit. Discover these
                // only after staging fails so ordinary checkpoints do not need another file scan.
                const untracked = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    "ls-files",
                    "--others",
                    "--full-name",
                    "--exclude-standard",
                    "-z",
                    "--",
                    ".",
                    ...artifactExclusions,
                  ],
                  env: commitEnv,
                  maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                });
                if (untracked.stdoutTruncated) return yield* error;
                const candidates = splitNullSeparatedGitStdoutPaths(untracked).filter((entry) =>
                  entry.endsWith("/"),
                );
                // Refuse excessive recovery work before probing any nested repositories.
                if (candidates.length > CHECKPOINT_RECOVERY_MAX_CANDIDATES) return yield* error;
                // Discover each child's repository instead of inheriting the server's Git bindings.
                const nestedRepoEnv = sanitizeCheckpointGitEnv();
                const repoTop = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: ["rev-parse", "--show-toplevel"],
                  env: nestedRepoEnv,
                  allowNonZeroExit: true,
                }).pipe(
                  Effect.map((res) =>
                    res.exitCode === 0 ? res.stdout.trim() || input.cwd : input.cwd,
                  ),
                  Effect.orElseSucceed(() => input.cwd),
                );
                const exclusions: Array<string> = [...artifactExclusions];
                let nestedExcludedCount = 0;
                for (const entry of candidates) {
                  const nestedCwd = path.join(repoTop, entry);
                  if (
                    (yield* fileSystem
                      .exists(path.join(nestedCwd, ".git"))
                      .pipe(Effect.mapError(() => error))) &&
                    !(yield* hasHeadCommit(nestedCwd, nestedRepoEnv))
                  ) {
                    exclusions.push(`:(exclude,top,literal)${entry}`);
                    nestedExcludedCount += 1;
                  }
                }
                if (nestedExcludedCount === 0) return yield* error;
                return yield* stageFiles(exclusions);
              }).pipe(
                // One budget covers discovery, queued Git admission, probes, and the staging retry.
                Effect.timeoutOrElse({
                  duration: CHECKPOINT_RECOVERY_TIMEOUT,
                  orElse: () => Effect.fail(error),
                }),
              ),
          }),
        );

        const writeTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [...indexConfig, ...durableWrite, "write-tree"],
          env: commitEnv,
        });
        const treeOid = writeTreeResult.stdout.trim();
        if (treeOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git write-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git write-tree returned an empty tree oid.",
          });
        }

        const message = `t3 checkpoint ref=${input.checkpointRef}`;
        // HEAD is the parent so listAuthoredPaths can see how HEAD moved between checkpoints.
        const commitTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            ...durableWrite,
            "commit-tree",
            treeOid,
            ...(headExists ? ["-p", "HEAD"] : []),
            "-m",
            message,
          ],
          env: commitEnv,
        });
        const commitOid = commitTreeResult.stdout.trim();
        if (commitOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git commit-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git commit-tree returned an empty commit oid.",
          });
        }

        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, "update-ref", input.checkpointRef, commitOid],
          env: cleanGitEnv,
        });
      }).pipe(Effect.ensuring(cleanupTempIndex));
    }),

    hasCheckpointRef: (input) =>
      resolveCheckpointCommit(input.cwd, input.checkpointRef).pipe(
        Effect.map((commit) => commit !== null),
      ),

    restoreCheckpoint: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";
      const cleanGitEnv = sanitizeCheckpointGitEnv();

      let commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);

      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }

      if (!commitOid) {
        return false;
      }

      // Guard against cross-branch / divergent HEAD restores unless explicitly allowed.
      if (input.allowHeadDrift !== true) {
        const [checkpointParentHead, currentHead] = yield* Effect.all(
          [resolveCommitParent(input.cwd, commitOid), resolveHeadCommit(input.cwd)],
          { concurrency: "unbounded" },
        );
        if (
          checkpointParentHead !== null &&
          currentHead !== null &&
          checkpointParentHead !== currentHead
        ) {
          const [parentIsAncestor, currentIsAncestor] = yield* Effect.all(
            [
              isCommitAncestor(input.cwd, checkpointParentHead, currentHead),
              isCommitAncestor(input.cwd, currentHead, checkpointParentHead),
            ],
            { concurrency: "unbounded" },
          );
          if (!parentIsAncestor && !currentIsAncestor) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git restore",
              cwd: input.cwd,
              exitCode: 1,
              detail:
                "Cannot restore checkpoint: current HEAD has diverged from the branch where this checkpoint was captured. Switch back to the original branch or set allowHeadDrift to proceed.",
            });
          }
        }
      }

      // Capture a pre-restore safety snapshot before mutating worktree or index
      // so pre-rewind edits are preserved and mid-flight failures can roll back atomically.
      const now = yield* DateTime.now;
      const preRestoreId = (yield* crypto.randomUUIDv4.pipe(Effect.orDie)).slice(0, 8);
      const preRestoreRef = CheckpointRef.make(
        `refs/alstead/pre-restore/${DateTime.toEpochMillis(now)}-${preRestoreId}`,
      );
      const collectSubmoduleExclusions = Effect.fn("GitVcsDriver.checkpoints.submoduleExclusions")(
        function* (cwd: string, targetCommitOid: string, env: NodeJS.ProcessEnv) {
          const paths = new Set<string>();
          const parseGitlinkOutput = (stdout: string) => {
            for (const record of stdout.split("\0")) {
              if (!record.startsWith("160000 ")) continue;
              const tabIndex = record.indexOf("\t");
              if (tabIndex === -1) continue;
              const relPath = record.slice(tabIndex + 1);
              if (relPath.length > 0) paths.add(relPath);
            }
          };

          const [currentStage, targetTree] = yield* Effect.all(
            [
              execute({
                operation,
                cwd,
                args: ["ls-files", "--stage", "--full-name", "-z", "--", "."],
                env,
                allowNonZeroExit: true,
                maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
              }),
              execute({
                operation,
                cwd,
                args: ["ls-tree", "-r", "--full-name", "-z", targetCommitOid, "--", "."],
                env,
                allowNonZeroExit: true,
                maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
              }),
            ],
            { concurrency: "unbounded" },
          );
          if (currentStage.exitCode === 0 && !currentStage.stdoutTruncated) {
            parseGitlinkOutput(currentStage.stdout);
          }
          if (targetTree.exitCode === 0 && !targetTree.stdoutTruncated) {
            parseGitlinkOutput(targetTree.stdout);
          }
          return [...paths];
        },
      );

      // Discover large/runaway untracked files and submodule working trees BEFORE
      // mutating the workspace so `git clean -fd` preserves them instead of
      // deleting post-checkpoint work inside submodules or excluded artifacts.
      const [{ relativePaths: preservedArtifactPaths }, submodulePaths] = yield* Effect.all(
        [
          collectLargeArtifactExclusions(input.cwd, cleanGitEnv),
          collectSubmoduleExclusions(input.cwd, commitOid, cleanGitEnv),
        ],
        { concurrency: "unbounded" },
      );
      const cleanExcludeArgs = [...preservedArtifactPaths, ...submodulePaths].flatMap((relPath) => [
        "-e",
        escapeGitCleanExcludePattern(relPath),
      ]);
      yield* checkpoints.captureCheckpoint({ cwd: input.cwd, checkpointRef: preRestoreRef });
      const preRestoreCommitOid = yield* resolveCheckpointCommit(input.cwd, preRestoreRef);
      yield* pruneOldPreRestoreRefs(input.cwd, cleanGitEnv);
      yield* Effect.annotateCurrentSpan({
        "checkpoint.pre_restore_ref": preRestoreRef,
      });

      const recreateWorkspace = fileSystem.makeDirectory(input.cwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new VcsProcessExitError({
              operation,
              command: "git restore",
              cwd: input.cwd,
              exitCode: 0,
              detail: `Could not recreate the checkpoint workspace: ${cause.message}`,
            }),
        ),
      );

      const applyWorktreeSnapshot = (targetCommitOid: string) =>
        Effect.gen(function* () {
          const tracked = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["ls-files", "--cached", `--with-tree=${targetCommitOid}`, "-z", "--", "."],
            env: cleanGitEnv,
          });
          // An empty index and checkpoint have nothing for git restore's pathspec to match.
          // Always disable `submodule.recurse` so user/repo gitconfig cannot clobber
          // initialized submodule working trees during checkpoint restore.
          if (tracked.stdout.length > 0) {
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                "-c",
                "submodule.recurse=false",
                "restore",
                "--source",
                targetCommitOid,
                "--worktree",
                "--staged",
                "--",
                ".",
              ],
              env: cleanGitEnv,
            });
          }
          // Restoring away the last tracked file can remove a nested workspace directory.
          yield* recreateWorkspace;
          const cleaned = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["-c", "submodule.recurse=false", "clean", "-fd", ...cleanExcludeArgs, "--", "."],
            env: cleanGitEnv,
            allowNonZeroExit: true,
          });
          if (cleaned.exitCode !== 0) {
            // Git can remove every child, then fail trying to remove './' itself.
            const emptiedWorkspace =
              cleaned.exitCode === 1 &&
              /^warning: failed to remove \.\/: [^\n]+$/.test(cleaned.stderr.trim()) &&
              (yield* fileSystem.readDirectory(input.cwd).pipe(
                Effect.map((entries) => entries.length === 0),
                Effect.orElseSucceed(() => false),
              ));
            if (!emptiedWorkspace)
              return yield* new VcsProcessExitError({
                operation,
                command: "git clean",
                cwd: input.cwd,
                exitCode: cleaned.exitCode,
                detail: cleaned.stderr.trim() || "Could not clean the checkpoint workspace.",
              });
          }
          // On Windows the same clean can remove './' and exit 0.
          yield* recreateWorkspace;

          const headExists = yield* hasHeadCommit(input.cwd, cleanGitEnv);
          if (headExists) {
            yield* execute({
              operation,
              cwd: input.cwd,
              args: ["-c", "submodule.recurse=false", "reset", "--quiet", "--", "."],
              env: cleanGitEnv,
            });
          }
        });

      yield* applyWorktreeSnapshot(commitOid).pipe(
        Effect.catch((restoreError) =>
          Effect.gen(function* () {
            if (preRestoreCommitOid !== null) {
              yield* applyWorktreeSnapshot(preRestoreCommitOid).pipe(
                Effect.tapError((rollbackError) =>
                  Effect.logWarning(
                    "Failed to roll back workspace to pre-restore safety snapshot",
                    { cwd: input.cwd, preRestoreRef, rollbackError },
                  ),
                ),
                Effect.ignore,
              );
            }
            return yield* restoreError;
          }),
        ),
      );

      return true;
    }),

    diffCheckpoints: Effect.fn("GitVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      if (input.filePaths?.length === 0) return "";
      yield* Effect.annotateCurrentSpan({
        "checkpoint.cwd": input.cwd,
        "checkpoint.from_ref": input.fromCheckpointRef,
        "checkpoint.to_ref": input.toCheckpointRef,
        "checkpoint.ignore_whitespace": input.ignoreWhitespace,
        "checkpoint.format": input.format ?? "patch",
        "checkpoint.fallback_from_to_head": input.fallbackFromToHead,
      });

      let fromRevision: string = input.fromCheckpointRef;
      if (input.fallbackFromToHead === true) {
        const resolvedFromCommit = yield* resolveCheckpointCommit(
          input.cwd,
          input.fromCheckpointRef,
        );
        if (resolvedFromCommit) {
          fromRevision = resolvedFromCommit;
        } else {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Checkpoint ref is unavailable for diff operation.",
            });
          }
          fromRevision = headCommit;
        }
      }

      const result = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "diff",
          ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          ...PATCH_RENDER_PREFIX_ARGS,
          ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          `${fromRevision}^{commit}`,
          `${input.toCheckpointRef}^{commit}`,
          // Paths are repository-relative, while cwd can be a subdirectory.
          ...(input.filePaths
            ? ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`)]
            : []),
        ],
        env: sanitizeCheckpointGitEnv(),
        allowNonZeroExit: true,
        maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: input.format === "numstat" ? "error" : "truncate",
      });

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git diff",
          cwd: input.cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
        });
      }

      return result.stdout;
    }),

    listAuthoredPaths: Effect.fn("GitVcsDriver.checkpoints.listAuthoredPaths")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.listAuthoredPaths";
      const cleanGitEnv = sanitizeCheckpointGitEnv();
      const heads = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "log",
          "--no-walk=unsorted",
          "--format=%P %ct",
          `${input.fromCheckpointRef}^{commit}`,
          `${input.toCheckpointRef}^{commit}`,
        ],
        env: cleanGitEnv,
      });
      // Each line is "<parent> <committer time>". The parent is the HEAD at capture.
      const [fromLine = "", toLine = ""] = heads.stdout.trimEnd().split("\n");
      const [startHead = "", capturedAt = ""] = fromLine.split(" ");
      const [endHead = ""] = toLine.split(" ");
      if (startHead === "" || endHead === "" || startHead === endHead) {
        return null;
      }

      const listPaths = (args: ReadonlyArray<string>) =>
        execute({
          operation,
          cwd: input.cwd,
          args: [...args, "--name-only", "-z", "--no-renames", "--no-ext-diff"],
          env: cleanGitEnv,
          maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\0")));
      // Remerge diff lists a merge's paths only where the result differs from Git's
      // automatic merge, so a merge keeps its conflict fixes and drops clean upstream changes.
      const pathLists = yield* Effect.all(
        [
          listPaths(["diff", startHead, `${input.fromCheckpointRef}^{commit}`]),
          listPaths(["diff", endHead, `${input.toCheckpointRef}^{commit}`]),
          listPaths(["log", "--format=", "--diff-merges=remerge", `${endHead}..${startHead}`]),
          listPaths([
            "log",
            "--format=",
            "--diff-merges=remerge",
            `--since=@${capturedAt}`,
            `${startHead}..${endHead}`,
          ]),
        ],
        { concurrency: "unbounded" },
      );
      return new Set(pathLists.flat().filter((path) => path.length > 0));
    }),

    deleteCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        const cleanGitEnv = sanitizeCheckpointGitEnv();
        yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            execute({
              operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
              cwd: input.cwd,
              args: ["update-ref", "-d", checkpointRef],
              env: cleanGitEnv,
              allowNonZeroExit: true,
            }),
          { discard: true },
        );
      },
    ),
  };

  return {
    capabilities,
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  };
});

export const makeVcsDriver = Effect.gen(function* () {
  const driver = yield* makeVcsDriverShape();
  return VcsDriver.VcsDriver.of(driver);
});

export const make = Effect.gen(function* () {
  const git = yield* makeGitVcsDriverCore();
  return GitVcsDriver.of(git);
});

export const layerVcs = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver);
export const layer = Layer.effect(GitVcsDriver, make);
