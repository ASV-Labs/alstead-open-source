// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { parseExecutableLookupOutput } from "./HostHardwareDiscovery.ts";
import { parseWindowsBatteryJson } from "./PersistentResourceGuard.ts";
import {
  resolveShellInvocation,
  runShellVerifier,
  sanitizeDiagnosticShellOutput,
} from "./ShellVerifier.ts";

describe("Persistent Mode cross-platform Windows/POSIX helpers", () => {
  it("resolves cmd.exe on win32 and /bin/sh on POSIX for ShellVerifier", () => {
    const winDefault = resolveShellInvocation("pnpm test", "win32", {});
    expect(winDefault).toEqual({
      file: "cmd.exe",
      args: ["/d", "/s", "/c", "pnpm test"],
    });

    const winComSpec = resolveShellInvocation("node -v", "win32", {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    });
    expect(winComSpec).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "node -v"],
    });

    const posix = resolveShellInvocation("pnpm test", "darwin", {});
    expect(posix).toEqual({
      file: "/bin/sh",
      args: ["-lc", "pnpm test"],
    });
  });

  it("parses both POSIX which and Windows where.exe executable lookups", () => {
    expect(parseExecutableLookupOutput("/opt/homebrew/bin/ollama\n")).toBe(
      "/opt/homebrew/bin/ollama",
    );
    expect(
      parseExecutableLookupOutput(
        "C:\\Users\\charles\\AppData\\Local\\Programs\\Ollama\\ollama.exe\r\nC:\\Program Files\\Ollama\\ollama.exe\r\n",
      ),
    ).toBe("C:\\Users\\charles\\AppData\\Local\\Programs\\Ollama\\ollama.exe");
    expect(
      parseExecutableLookupOutput("INFO: Could not find files for the given pattern(s).\r\n"),
    ).toBeNull();
    expect(parseExecutableLookupOutput("   \r\n")).toBeNull();
  });

  it("parses Windows Win32_Battery JSON for discharging, charging, dual-battery, and desktop hosts", () => {
    expect(parseWindowsBatteryJson('{"BatteryStatus":1,"EstimatedChargeRemaining":18}')).toEqual({
      onBattery: true,
      percent: 18,
    });

    expect(parseWindowsBatteryJson('{"BatteryStatus":2,"EstimatedChargeRemaining":92}')).toEqual({
      onBattery: false,
      percent: 92,
    });

    expect(
      parseWindowsBatteryJson(
        '[{"BatteryStatus":1,"EstimatedChargeRemaining":40},{"BatteryStatus":2,"EstimatedChargeRemaining":60}]',
      ),
    ).toEqual({ onBattery: true, percent: 50 });

    // Desktop PC with no battery returns empty stdout or empty array
    expect(parseWindowsBatteryJson("")).toEqual({ onBattery: false, percent: null });
    expect(parseWindowsBatteryJson("[]")).toEqual({ onBattery: false, percent: null });
    expect(parseWindowsBatteryJson("not-json")).toEqual({ onBattery: false, percent: null });
  });

  it("redacts both POSIX and Windows hidden fixture paths in diagnostic ShellVerifier output", () => {
    const posix = sanitizeDiagnosticShellOutput(
      "Failed at /tmp/alstead-pm/hidden-eval/acceptance.test.mjs:12",
      true,
      "diagnostic",
    );
    expect(posix).not.toContain("/tmp/alstead-pm/hidden-eval");
    expect(posix).toContain("<protected-acceptance-fixture>");

    const win = sanitizeDiagnosticShellOutput(
      "Could not find '\"C:\\Users\\charl\\AppData\\Local\\Temp\\alstead-pm-dev1c\\hidden-eval\\acceptance.test.mjs\"'",
      true,
      "diagnostic",
    );
    expect(win).not.toContain("C:\\Users\\charl");
    expect(win).not.toContain("hidden-eval");
    expect(win).toContain("<protected-acceptance-fixture>");

    // 1. Windows drive & UNC paths containing spaces in ancestor folders
    const winWithSpaces = sanitizeDiagnosticShellOutput(
      "Failed at C:\\Users\\charl\\My Project\\hidden\\acceptance.test.mjs:12:3 (assertion failed)",
      true,
      "diagnostic",
    );
    expect(winWithSpaces).toBe("Failed at <protected-acceptance-fixture>:12:3 (assertion failed)");

    const uncWithSpaces = sanitizeDiagnosticShellOutput(
      "Cannot open \\\\fileserver\\My Share\\My Project\\hidden\\acceptance.test.mjs: permission denied",
      true,
      "diagnostic",
    );
    expect(uncWithSpaces).toBe("Cannot open <protected-acceptance-fixture>: permission denied");

    // 2. Root /hidden/... POSIX paths (and POSIX paths with spaces in ancestor folders)
    const posixRootHidden = sanitizeDiagnosticShellOutput(
      "Failed at /hidden/acceptance.test.mjs:7 and /hidden-eval/nested/check.mjs",
      true,
      "diagnostic",
    );
    expect(posixRootHidden).toBe(
      "Failed at <protected-acceptance-fixture>:7 and <protected-acceptance-fixture>",
    );

    const posixWithSpaces = sanitizeDiagnosticShellOutput(
      "Error in /Users/charl/My Project/hidden/acceptance.test.mjs",
      true,
      "diagnostic",
    );
    expect(posixWithSpaces).toBe("Error in <protected-acceptance-fixture>");

    // 3. Forward-slash Windows paths (with ancestor dirs, spaces, and drive-root /hidden)
    const winForwardSlash = sanitizeDiagnosticShellOutput(
      "Error in C:/Users/charl/hidden/acceptance.test.mjs and C:/Users/charl/My Project/hidden/acceptance.test.mjs",
      true,
      "diagnostic",
    );
    expect(winForwardSlash).toBe(
      "Error in <protected-acceptance-fixture> and <protected-acceptance-fixture>",
    );

    const winForwardSlashRoot = sanitizeDiagnosticShellOutput(
      "Cannot load C:/hidden/acceptance.test.mjs from /worktree/src/app.ts",
      true,
      "diagnostic",
    );
    expect(winForwardSlashRoot).toBe(
      "Cannot load <protected-acceptance-fixture> from /worktree/src/app.ts",
    );

    // 4. Preserve non-hidden paths and surrounding text even when "hidden" appears in prose
    const nonHiddenPathWithHiddenProse = sanitizeDiagnosticShellOutput(
      "Check C:\\Users\\charl\\My Project\\src\\app.ts failed hidden invariant",
      true,
      "diagnostic",
    );
    expect(nonHiddenPathWithHiddenProse).toBe(
      "Check C:\\Users\\charl\\My Project\\src\\app.ts failed hidden invariant",
    );

    const quotedWithSpacesEverywhere = sanitizeDiagnosticShellOutput(
      'Could not execute "C:\\Users\\charl\\My Project\\hidden dir\\check script.mjs"',
      true,
      "diagnostic",
    );
    expect(quotedWithSpacesEverywhere).toBe('Could not execute "<protected-acceptance-fixture>"');
  });

  it("executes quoted script paths cleanly in ShellVerifier on the active host", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-sv-quote-"));
    try {
      const worktreeDir = NodePath.join(tmpDir, "work tree");
      const hiddenDir = NodePath.join(tmpDir, "hidden dir");
      await NodeFSP.mkdir(worktreeDir, { recursive: true });
      await NodeFSP.mkdir(hiddenDir, { recursive: true });
      const scriptPath = NodePath.join(hiddenDir, "check script.mjs");
      await NodeFSP.writeFile(scriptPath, 'console.log("SHELL_VERIFIER_QUOTED_OK");\n', "utf8");

      const out = await runShellVerifier({
        feedbackMode: "diagnostic",
        devConfig: {
          sourceRepoPath: worktreeDir,
          worktreePath: worktreeDir,
          worktreeBranch: "test-branch",
          baseRef: "HEAD",
          protectedPaths: [],
          protectedBaselineHashes: {},
          allowTestFileEdits: false,
          autoCheckpointCommits: false,
          shellChecks: [
            {
              id: "quoted",
              label: "Quoted Path Check",
              kind: "acceptance",
              command: `"${process.execPath}" "${scriptPath}"`,
              isProtectedAcceptance: true,
            },
          ],
        },
      });
      expect(out.result.passed).toBe(true);
      expect(out.checks[0]?.outputExcerpt).toContain("SHELL_VERIFIER_QUOTED_OK");
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
