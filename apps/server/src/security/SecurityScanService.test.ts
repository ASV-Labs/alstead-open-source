// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PatchlineClient } from "./PatchlineClient.ts";
import { isCwdWithinAllowedRoots, makeSecurityScanService } from "./SecurityScanService.ts";

const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-sec-scan-"));
  tempDirs.push(dir);
  NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("SecurityScanService", () => {
  it.effect(
    "detects staged secrets, .env files, and Patchline advisories, then remediates via unstageAndIgnore and allowlistFinding",
    () =>
      Effect.gen(function* () {
        const repo = yield* Effect.promise(() => makeTempGitRepo());
        const fakeKey = ["sk", "ant", "api03", `${"Ab12".repeat(4)}${"Cd34".repeat(4)}`].join("-");

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(repo, ".env"), `ANTHROPIC_API_KEY=${fakeKey}\n`, "utf8"),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(repo, "package.json"),
            JSON.stringify({
              name: "demo-app",
              dependencies: { mongodb: "^7.5.0", "@supabase/supabase-js": "^2.40.0" },
            }),
            "utf8",
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(repo, "index.ts"),
            `export const token = "${fakeKey}";\n`,
            "utf8",
          ),
        );
        NodeChildProcess.execFileSync("git", ["add", ".env", "package.json", "index.ts"], {
          cwd: repo,
        });

        const mockFetch: typeof fetch = async (input) => {
          const url = String(input);
          if (url.endsWith("/index.json")) {
            return new Response(
              JSON.stringify({
                generated_at: "2026-12-10T13:50:17Z",
                advisories: [
                  {
                    id: "GHSA-qmhq-mh7j-xr7c",
                    headline: "mongodb SRV redirect",
                    severity: "CRITICAL",
                    kev: true,
                    urgency: "patch-now",
                    packages: [{ ecosystem: "npm", name: "mongodb", fixed: ["7.8.0"] }],
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify([
              {
                id: "supabase-rls",
                title: "Turn on row-level security for every Supabase table",
                why: "Protect tables from anon access.",
                prompt: "Audit Supabase RLS.",
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        };

        const service = makeSecurityScanService({
          patchlineClient: new PatchlineClient({
            baseUrl: "https://patchline.test/data",
            fetchImpl: mockFetch,
          }),
        });

        const scan1 = yield* service.run({ cwd: repo, scope: "project", includePatchline: true });

        // Raw secret must NEVER appear anywhere in serialized RPC output.
        expect(JSON.stringify(scan1)).not.toContain(fakeKey);
        expect(scan1.patchline.source).toBe("live");
        expect(scan1.patchline.matchedCount).toBe(1);
        expect(scan1.patchline.hardeningCount).toBe(1);
        expect(scan1.findings.map((f) => f.ruleId)).toEqual(
          expect.arrayContaining([
            "file.dotenv-committed",
            "secret.anthropic-api-key",
            "patchline.GHSA-qmhq-mh7j-xr7c",
            "patchline.hardening.supabase-rls",
          ]),
        );

        // 1-click remediation #1: unstage .env and add to .gitignore
        const unstageRes = yield* service.unstageAndIgnore({ cwd: repo, filePath: ".env" });
        expect(unstageRes.addedToGitignore).toBe(true);
        const gitignore = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(repo, ".gitignore"), "utf8"),
        );
        expect(gitignore).toContain(".env");

        // 1-click remediation #2: allowlist the index.ts finding fingerprint
        const indexFinding = scan1.findings.find(
          (f) => f.filePath === "index.ts" && f.ruleId === "secret.anthropic-api-key",
        );
        expect(indexFinding).toBeDefined();
        const allowRes = yield* service.allowlistFinding({
          cwd: repo,
          fingerprint: indexFinding!.id,
          note: "synthetic test",
        });
        expect(allowRes.added).toBe(true);

        // Re-scan: .env is now ignored by git and index.ts finding is allowlisted
        const scan2 = yield* service.run({ cwd: repo, scope: "project", includePatchline: true });
        expect(scan2.patchline.source).toBe("cached");
        expect(scan2.findings.some((f) => f.filePath === ".env")).toBe(false);
        expect(scan2.findings.some((f) => f.id === indexFinding!.id)).toBe(false);
        expect(scan2.ignoredCount).toBeGreaterThanOrEqual(1);
      }),
  );

  it.effect("refuses path traversal on unstageAndIgnore", () =>
    Effect.gen(function* () {
      const repo = yield* Effect.promise(() => makeTempGitRepo());
      const service = makeSecurityScanService();
      const exit = yield* Effect.exit(
        service.unstageAndIgnore({ cwd: repo, filePath: "../outside.env" }),
      );
      expect(exit._tag).toBe("Failure");
    }),
  );

  it.effect(
    "detects custom watchlist keywords and hardcoded developer home paths, redacts keywords, and supports allowlisting",
    () =>
      Effect.gen(function* () {
        const repo = yield* Effect.promise(() => makeTempGitRepo());
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(repo, "config.ts"),
            [
              `export const codename = "ProjectFalcon";`,
              `export const localDir = "/Users/alice/secret/data";`,
            ].join("\n"),
            "utf8",
          ),
        );
        NodeChildProcess.execFileSync("git", ["add", "config.ts"], { cwd: repo });

        const service = makeSecurityScanService();
        const scan1 = yield* service.run({
          cwd: repo,
          scope: "changes",
          includePatchline: false,
          includeBuiltInDictionary: true,
          customKeywords: ["ProjectFalcon"],
        });

        expect(JSON.stringify(scan1)).not.toContain("ProjectFalcon");
        const watchlistFinding = scan1.findings.find((f) => f.ruleId === "custom.watchlist-term");
        const homePathFinding = scan1.findings.find((f) => f.ruleId === "hygiene.local-home-path");
        expect(watchlistFinding).toBeDefined();
        expect(watchlistFinding?.severity).toBe("high");
        expect(watchlistFinding?.category).toBe("confidential-term");
        expect(homePathFinding).toBeDefined();
        expect(homePathFinding?.severity).toBe("medium");
        expect(homePathFinding?.category).toBe("confidential-term");

        // Toggling built-in dictionary off suppresses home path while keeping custom watchlist active.
        const scanNoDict = yield* service.run({
          cwd: repo,
          scope: "changes",
          includePatchline: false,
          includeBuiltInDictionary: false,
          customKeywords: ["ProjectFalcon"],
        });
        expect(scanNoDict.findings.map((f) => f.ruleId)).toEqual(["custom.watchlist-term"]);

        // Both findings are allowlistable via exact fingerprints.
        yield* service.allowlistFinding({
          cwd: repo,
          fingerprint: watchlistFinding!.id,
          note: "intentional fixture",
        });
        yield* service.allowlistFinding({
          cwd: repo,
          fingerprint: homePathFinding!.id,
          note: "intentional fixture",
        });

        const scanAfterAllowlist = yield* service.run({
          cwd: repo,
          scope: "changes",
          includePatchline: false,
          includeBuiltInDictionary: true,
          customKeywords: ["ProjectFalcon"],
        });
        expect(scanAfterAllowlist.findings).toHaveLength(0);
        expect(scanAfterAllowlist.ignoredCount).toBe(2);
      }),
  );

  it.effect("defaults includePatchline to false for strict zero-egress scanning", () =>
    Effect.gen(function* () {
      const repo = yield* Effect.promise(() => makeTempGitRepo());
      let fetchCalls = 0;
      const service = makeSecurityScanService({
        patchlineClient: new PatchlineClient({
          baseUrl: "https://patchline.test/data",
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response("{}", { status: 200 });
          },
        }),
      });
      const result = yield* service.run({ cwd: repo, scope: "changes" });
      expect(result.patchline.enabled).toBe(false);
      expect(result.patchline.source).toBe("disabled");
      expect(typeof result.gitleaksAvailable).toBe("boolean");
      expect(fetchCalls).toBe(0);
    }),
  );

  it.effect("confines security scan roots to registered projects and rejects escapes", () =>
    Effect.gen(function* () {
      const repo = yield* Effect.promise(() => makeTempGitRepo());
      const outside = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-sec-outside-")),
      );
      tempDirs.push(outside);
      const subDir = NodePath.join(repo, "packages", "web");
      yield* Effect.promise(() => NodeFSP.mkdir(subDir, { recursive: true }));
      const symlinkPath = NodePath.join(repo, "escape-link");
      yield* Effect.promise(() => NodeFSP.symlink(outside, symlinkPath));

      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots(repo, [repo]))).toBe(true);
      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots(subDir, [repo]))).toBe(true);
      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots(outside, [repo]))).toBe(false);
      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots(`${repo}-sibling`, [repo]))).toBe(
        false,
      );
      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots(symlinkPath, [repo]))).toBe(false);
      expect(yield* Effect.promise(() => isCwdWithinAllowedRoots("/etc", [repo]))).toBe(false);
    }),
  );

  it.effect(
    "skips in-repo file/directory symlinks escaping project root during run, dependency collection, and rejects them in unstageAndIgnore",
    () =>
      Effect.gen(function* () {
        const repo = yield* Effect.promise(() => makeTempGitRepo());
        const outside = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-sec-escape-")),
        );
        tempDirs.push(outside);

        const outsideKey = ["sk", "ant", "api03", `${"Zx98".repeat(4)}${"Qw12".repeat(4)}`].join(
          "-",
        );
        const outsideSecretFile = NodePath.join(outside, "host-secret.env");
        const outsidePkgJson = NodePath.join(outside, "package.json");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(outsideSecretFile, `ANTHROPIC_API_KEY=${outsideKey}\n`, "utf8");
          await NodeFSP.writeFile(
            outsidePkgJson,
            JSON.stringify({ name: "outside", dependencies: { mongodb: "^7.5.0" } }),
            "utf8",
          );
          await NodeFSP.symlink(outsideSecretFile, NodePath.join(repo, "leaked-link.ts"));
          await NodeFSP.symlink(outsidePkgJson, NodePath.join(repo, "package.json"));
          await NodeFSP.symlink(outside, NodePath.join(repo, "linked-outside-dir"));
          await NodeFSP.writeFile(
            NodePath.join(repo, "clean.ts"),
            "export const ok = 1;\n",
            "utf8",
          );
        });
        NodeChildProcess.execFileSync(
          "git",
          ["add", "leaked-link.ts", "package.json", "linked-outside-dir", "clean.ts"],
          { cwd: repo },
        );

        const mockFetch: typeof fetch = async (input) => {
          const url = String(input);
          if (url.endsWith("/index.json")) {
            return new Response(
              JSON.stringify({
                generated_at: "2026-12-10T13:50:17Z",
                advisories: [
                  {
                    id: "GHSA-qmhq-mh7j-xr7c",
                    headline: "mongodb SRV redirect",
                    severity: "CRITICAL",
                    kev: true,
                    urgency: "patch-now",
                    packages: [{ ecosystem: "npm", name: "mongodb", fixed: ["7.8.0"] }],
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("[]", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        };

        const service = makeSecurityScanService({
          patchlineClient: new PatchlineClient({
            baseUrl: "https://patchline.test/data",
            fetchImpl: mockFetch,
          }),
        });

        // Escaping symlinks must never be read or produce findings (neither file scan nor Patchline deps).
        const scan = yield* service.run({ cwd: repo, scope: "project", includePatchline: true });
        expect(scan.findings).toHaveLength(0);
        expect(scan.filesScanned).toBe(1);
        expect(scan.patchline.matchedCount).toBe(0);
        expect(JSON.stringify(scan)).not.toContain(outsideKey);

        // unstageAndIgnore must reject an escaping symlink target with invalid_path.
        const unstageErr = yield* service
          .unstageAndIgnore({ cwd: repo, filePath: "leaked-link.ts" })
          .pipe(Effect.flip);
        expect(unstageErr.code).toBe("invalid_path");
      }),
  );
});
