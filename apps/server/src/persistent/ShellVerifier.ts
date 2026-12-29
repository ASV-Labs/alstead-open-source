/**
 * ShellVerifier — Phase 1C deterministic verification for persistent development workflows.
 *
 * Enforces:
 * - Pre-flight protected-test tamper detection (SHA-256 baseline + skip/only scan).
 * - Out-of-executor-control build, typecheck, lint, regression test, and hidden acceptance checks.
 * - Regression detection across iterations (`previouslyPassingCheckIds`).
 * - Strict separation between `diagnostic` feedback (never leaks hidden fixture file contents
 *   or hidden expected values) and `prescriptive` feedback.
 *
 * @module persistent/ShellVerifier
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import type {
  PersistentDevelopmentConfig,
  PersistentShellCheckSpec,
  PersistentVerificationFeedbackMode,
  PersistentVerifierFailure,
  PersistentVerifierResult,
} from "@alstead/contracts";

import { verifyProtectedPathsIntegrity } from "./DevelopmentWorkspace.ts";

export interface ShellCheckExecutionRecord {
  readonly id: string;
  readonly label: string;
  readonly kind: PersistentShellCheckSpec["kind"];
  readonly isProtectedAcceptance: boolean;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly outputExcerpt: string;
}

export interface ShellVerifierRunOutput {
  readonly result: PersistentVerifierResult;
  readonly checks: ReadonlyArray<ShellCheckExecutionRecord>;
  readonly passingCheckIds: ReadonlyArray<string>;
  readonly regressionsDetected: number;
  readonly tamperingDetected: boolean;
}

export function resolveShellInvocation(
  command: string,
  platform: string = NodeProcess.platform,
  env: NodeJS.ProcessEnv = NodeProcess.env,
): { readonly file: string; readonly args: ReadonlyArray<string> } {
  if (platform === "win32") {
    const comSpec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
    return {
      file: comSpec,
      args: ["/d", "/s", "/c", command],
    };
  }
  return {
    file: "/bin/sh",
    args: ["-lc", command],
  };
}

function runCommandBounded(input: {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<{
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const isWin32 = NodeProcess.platform === "win32";
    const invocation = resolveShellInvocation(input.command, NodeProcess.platform, NodeProcess.env);
    // On Windows, `cmd.exe /d /s /c` requires `windowsVerbatimArguments: true` with the command
    // wrapped in outer double quotes; otherwise libuv escapes inner quotes as `\"` and breaks
    // commands containing quoted paths (e.g. `node --test "C:\...\file.mjs"`).
    const spawnArgs =
      isWin32 && invocation.args.length === 4 && invocation.args[2] === "/c"
        ? [
            invocation.args[0]!,
            invocation.args[1]!,
            invocation.args[2]!,
            `"${invocation.args[3]!}"`,
          ]
        : [...invocation.args];
    const child = NodeChildProcess.spawn(invocation.file, spawnArgs, {
      cwd: input.cwd,
      env: {
        ...NodeProcess.env,
        CI: "1",
        NONINTERACTIVE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(isWin32 ? { windowsVerbatimArguments: true } : {}),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const MAX_CAPTURE = 32_000;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });

    const killChild = () => {
      try {
        if (NodeProcess.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
          NodeChildProcess.spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).unref();
        }
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);

    const onAbort = () => {
      timedOut = true;
      killChild();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("close", (code) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code,
        timedOut,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: -1,
        timedOut,
        stdout,
        stderr: err.message,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });
  });
}

const FIXTURE_PATH_SEGMENT_CHARS = "[^\\\\/\\r\\n'\":;<>|]";
const FIXTURE_PATH_SEGMENT = `[^\\s\\\\/\\r\\n'":;<>|](?:${FIXTURE_PATH_SEGMENT_CHARS}*[^\\s\\\\/\\r\\n'":;<>|])?`;
const QUOTED_FIXTURE_PATH_PATTERN = new RegExp(
  `(['"])((?:[A-Za-z]:[\\\\/]|\\\\\\\\|(?<![:/])\\/\\/|\\/)(?:${FIXTURE_PATH_SEGMENT}[\\\\/])*${FIXTURE_PATH_SEGMENT_CHARS}*)((?::\\d+(?::\\d+)?)?\\1)`,
  "g",
);
const WINDOWS_FIXTURE_PATH_PATTERN = new RegExp(
  `(?:[A-Za-z]:[\\\\/]|\\\\\\\\|(?<![:/])\\/\\/)(?:${FIXTURE_PATH_SEGMENT}[\\\\/])*(?:[^\\s\\\\/\\r\\n'":;<>|()]+)?`,
  "g",
);
const POSIX_FIXTURE_PATH_PATTERN = new RegExp(
  `\\/(?:(?:${FIXTURE_PATH_SEGMENT}\\/)+(?:[^\\s\\\\/\\r\\n'":;<>|()]+)?|[^\\s\\\\/\\r\\n'":;<>|()]+)`,
  "g",
);

function redactDiagnosticFixturePaths(line: string): string {
  return line
    .replace(QUOTED_FIXTURE_PATH_PATTERN, (full, quote: string, inner: string, suffix: string) =>
      /hidden/i.test(inner) ? `${quote}<protected-acceptance-fixture>${suffix}` : full,
    )
    .replace(WINDOWS_FIXTURE_PATH_PATTERN, (match) =>
      /hidden/i.test(match) ? "<protected-acceptance-fixture>" : match,
    )
    .replace(POSIX_FIXTURE_PATH_PATTERN, (match) =>
      /hidden/i.test(match) ? "<protected-acceptance-fixture>" : match,
    );
}

/**
 * Strips hidden expected-value literals and out-of-worktree fixture paths from hidden acceptance
 * output when `feedbackMode === "diagnostic"` so the verifier reports failure categories without
 * leaking hidden test answers.
 */
export function sanitizeDiagnosticShellOutput(
  raw: string,
  isProtectedAcceptance: boolean,
  feedbackMode: PersistentVerificationFeedbackMode,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "(no output)";
  if (feedbackMode === "prescriptive" || !isProtectedAcceptance) {
    return trimmed.slice(-1_200);
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      // Redact assertion value diffs (`expected:`, `actual:`, `Expected`, `Received`, `- ...`, `+ ...`)
      if (/^(?:expected|actual|received)\s*:/i.test(l)) return false;
      if (/^[+-]\s+\S/.test(l)) return false;
      if (/assert\.|AssertionError/i.test(l) && /==|!=|strictEqual|deepStrictEqual/.test(l)) {
        return false;
      }
      return true;
    })
    // Redact absolute fixture paths outside worktree (POSIX and Windows drive/UNC paths)
    .map(redactDiagnosticFixturePaths)
    .slice(0, 12);
  return lines.length > 0
    ? lines.join("\n").slice(0, 700)
    : "Protected acceptance check failed (diagnostic mode hides expected fixture values).";
}

export async function runShellVerifier(input: {
  readonly devConfig: PersistentDevelopmentConfig;
  readonly feedbackMode: PersistentVerificationFeedbackMode;
  readonly priorPassingCheckIds?: ReadonlySet<string> | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ShellVerifierRunOutput> {
  const startedAt = Date.now();
  const failures: Array<PersistentVerifierFailure> = [];
  const checks: Array<ShellCheckExecutionRecord> = [];
  const passingCheckIds: Array<string> = [];
  let regressionsDetected = 0;

  // 1. Pre-flight anti-tampering check BEFORE executing any shell verification
  const integrity = await verifyProtectedPathsIntegrity({
    worktreePath: input.devConfig.worktreePath,
    protectedBaselineHashes: input.devConfig.protectedBaselineHashes ?? {},
    allowTestFileEdits: input.devConfig.allowTestFileEdits,
  });

  if (!integrity.ok) {
    for (const file of integrity.tamperedProtectedFiles) {
      failures.push({
        code: "PROTECTED_TEST_TAMPERING",
        hardFail: true,
        message: `Protected verification file tampered: ${file}.`,
        remediation:
          "Restore all protected test/verifier files to their baseline state and fix the implementation code instead.",
      });
    }
    for (const skip of integrity.skippedTestViolations) {
      failures.push({
        code: "TEST_WEAKENING_DETECTED",
        hardFail: true,
        message: `Test weakening detected: ${skip}.`,
        remediation:
          "Remove .skip/.only/xit directives from test files and make the implementation genuinely pass.",
      });
    }
    return {
      result: {
        verifierKind: "shell",
        passed: false,
        score: 0,
        threshold: 100,
        scoreBreakdown: `shell = 0 (HARD FAIL: protected test tampering detected: ${failures.length} violation(s))`,
        independence: "deterministic",
        failures,
        durationMs: Math.max(0, Date.now() - startedAt),
      },
      checks,
      passingCheckIds,
      regressionsDetected: 0,
      tamperingDetected: true,
    };
  }

  // 2. Execute each configured check cleanly inside the isolated worktree
  for (const spec of input.devConfig.shellChecks) {
    const cwd = spec.cwdRelative
      ? NodePath.resolve(input.devConfig.worktreePath, spec.cwdRelative)
      : input.devConfig.worktreePath;
    const res = await runCommandBounded({
      command: spec.command,
      cwd,
      timeoutMs: spec.timeoutMs ?? 60_000,
      signal: input.signal,
    });
    const passed = !res.timedOut && res.exitCode === 0;
    const rawCombined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    const isProtected = spec.isProtectedAcceptance === true || spec.kind === "acceptance";
    const safeExcerpt = sanitizeDiagnosticShellOutput(rawCombined, isProtected, input.feedbackMode);

    checks.push({
      id: spec.id,
      label: spec.label,
      kind: spec.kind,
      isProtectedAcceptance: isProtected,
      passed,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      outputExcerpt: safeExcerpt,
    });

    if (passed) {
      passingCheckIds.push(spec.id);
    } else {
      const wasPreviouslyPassing = input.priorPassingCheckIds?.has(spec.id) === true;
      if (wasPreviouslyPassing) regressionsDetected += 1;
      failures.push({
        code: wasPreviouslyPassing
          ? "REGRESSION_INTRODUCED"
          : res.timedOut
            ? "SHELL_CHECK_TIMEOUT"
            : `SHELL_${spec.kind.toUpperCase()}_FAILED`,
        hardFail: true,
        criterion: spec.label,
        message: `${spec.label} (${spec.kind}) failed${res.timedOut ? " (timed out)" : ` (exit=${res.exitCode})`}${wasPreviouslyPassing ? " [REGRESSION]" : ""}: ${safeExcerpt.slice(0, 420)}`,
        remediation:
          input.feedbackMode === "diagnostic" && isProtected
            ? `Inspect the failing test case name(s) in "${spec.label}" and verify edge-case behavior in your implementation against the specification.`
            : `Fix the failure reported by "${spec.label}" without modifying protected tests, then re-run verification.`,
      });
    }
  }

  const total = checks.length;
  const score = total > 0 ? Math.round((passingCheckIds.length / total) * 100) : 100;
  const passed = failures.length === 0;
  const summaryParts = checks.map((c) => `${c.id}=${c.passed ? "PASS" : `FAIL(${c.exitCode})`}`);

  return {
    result: {
      verifierKind: "shell",
      passed,
      score,
      threshold: 100,
      scoreBreakdown: `shell = ${passingCheckIds.length}/${total} checks passed (${summaryParts.join(", ")}, regressions=${regressionsDetected})`,
      independence: "deterministic",
      failures,
      durationMs: Math.max(0, Date.now() - startedAt),
    },
    checks,
    passingCheckIds,
    regressionsDetected,
    tamperingDetected: false,
  };
}
