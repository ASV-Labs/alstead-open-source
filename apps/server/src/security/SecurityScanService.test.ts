// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@alstead/shared/HostProcess";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { PatchlineClient, validatePatchlineBaseUrl } from "./PatchlineClient.ts";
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
            dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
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
            dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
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

  it.effect(
    "refuses intra-repo symlinks on O_NOFOLLOW writes (.gitignore and .alstead-security-ignore) and rejects FIFOs on read without hanging",
    () =>
      Effect.gen(function* () {
        const repo = yield* Effect.promise(() => makeTempGitRepo());
        const service = makeSecurityScanService();
        const victim = NodePath.join(repo, "important.txt");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(victim, "do-not-overwrite\n", "utf8");
          await NodeFSP.writeFile(NodePath.join(repo, "secret.env"), "SECRET=1\n", "utf8");
          // Intra-repo symlinks targeting another file inside the SAME repo must still be refused!
          await NodeFSP.symlink(victim, NodePath.join(repo, ".gitignore"));
          await NodeFSP.symlink(victim, NodePath.join(repo, ".alstead-security-ignore"));
        });

        const unstageErr = yield* service
          .unstageAndIgnore({ cwd: repo, filePath: "secret.env" })
          .pipe(Effect.flip);
        expect(unstageErr.code).toBe("invalid_path");

        const allowlistErr = yield* service
          .allowlistFinding({ cwd: repo, fingerprint: "abc123" })
          .pipe(Effect.flip);
        expect(allowlistErr.code).toBe("invalid_path");
        expect(yield* Effect.promise(() => NodeFSP.readFile(victim, "utf8"))).toBe(
          "do-not-overwrite\n",
        );

        // Create a FIFO inside repo on POSIX and verify run() completes without hanging
        if ((yield* HostProcess.Platform) !== "win32") {
          const fifoPath = NodePath.join(repo, "blocking-pipe.ts");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );
          const scan = yield* service.run({
            cwd: repo,
            scope: "project",
            includePatchline: false,
          });
          expect(scan.cwd).toBe(NodePath.resolve(repo));
        }
      }),
  );

  it("PatchlineClient enforces https/loopback base URL validation and strict response body byte cap before JSON.parse", async () => {
    expect(() => validatePatchlineBaseUrl("http://evil.example.com/data")).toThrow(/https:/);
    expect(() => validatePatchlineBaseUrl("file:///etc/passwd")).toThrow(/https:/);
    expect(() => validatePatchlineBaseUrl("https://user:pass@example.com/data")).toThrow(
      /credentials/,
    );
    expect(
      validatePatchlineBaseUrl("https://raw.githubusercontent.com/ASV-Labs/patchline-data/main/"),
    ).toBe("https://raw.githubusercontent.com/ASV-Labs/patchline-data/main");
    expect(validatePatchlineBaseUrl("http://127.0.0.1:8787/data/")).toBe(
      "http://127.0.0.1:8787/data",
    );

    let fetchCalls = 0;
    const blockedClient = new PatchlineClient({
      baseUrl: "http://evil.example.com/patchline",
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    const blockedFeed = await blockedClient.fetchFeed();
    expect(blockedFeed.source).toBe("offline");
    expect(blockedFeed.error).toContain("https:");
    expect(fetchCalls).toBe(0);

    // Oversized response body is rejected before JSON.parse
    const oversizedPayload = JSON.stringify({
      advisories: [{ id: "big", data: "x".repeat(4096) }],
    });
    const cappedClient = new PatchlineClient({
      baseUrl: "http://127.0.0.1:9999/patchline",
      maxResponseBytes: 512,
      fetchImpl: (async () =>
        new Response(oversizedPayload, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const cappedFeed = await cappedClient.fetchFeed();
    expect(cappedFeed.source).toBe("offline");
    expect(cappedFeed.error).toContain("exceeded max size");
  });

  it("isCwdWithinAllowedRoots rejects .git and .git/hooks subdirectories (BLOCKER-1)", async () => {
    const repo = await makeTempGitRepo();
    await NodeFSP.mkdir(NodePath.join(repo, ".git", "hooks"), { recursive: true });
    expect(await isCwdWithinAllowedRoots(repo, [repo])).toBe(true);
    expect(await isCwdWithinAllowedRoots(NodePath.join(repo, ".git"), [repo])).toBe(false);
    expect(await isCwdWithinAllowedRoots(NodePath.join(repo, ".git", "hooks"), [repo])).toBe(false);
    expect(await isCwdWithinAllowedRoots(NodePath.join(repo, ".GIT", "hooks"), [repo])).toBe(false);
  });

  it("PatchlineClient blocks SSRF private/metadata targets and validates redirects BEFORE fetching (MAJOR-10)", async () => {
    for (const ssrfUrl of [
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/data",
      "https://172.16.0.5/data",
      "https://192.168.1.10/data",
      "https://0.0.0.0/data",
      "https://[fe80::1]/data",
      "https://[fc00::1]/data",
      "https://[::ffff:169.254.169.254]/data",
    ]) {
      expect(() => validatePatchlineBaseUrl(ssrfUrl)).toThrow(/blocked|https:/);
    }

    const requestedUrls: string[] = [];
    const seenRedirectOptions: Array<string | undefined> = [];
    const redirectClient = new PatchlineClient({
      baseUrl: "https://patchline.example.com/feed",
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: (async (input, init) => {
        const target = String(input);
        requestedUrls.push(target);
        seenRedirectOptions.push(init?.redirect);
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }) as typeof fetch,
    });
    const feed = await redirectClient.fetchFeed();
    expect(feed.source).toBe("offline");
    expect(seenRedirectOptions.every((mode) => mode === "manual")).toBe(true);
    // ZERO requests must ever be sent to the cloud metadata IP.
    expect(requestedUrls.some((url) => url.includes("169.254.169.254"))).toBe(false);

    // External HTTPS -> loopback HTTP redirect MUST be blocked with zero requests to 127.0.0.1 (MAJOR-1).
    const loopbackRequests: string[] = [];
    const loopbackRedirectClient = new PatchlineClient({
      baseUrl: "https://patchline.example.com/feed",
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: (async (input) => {
        const target = String(input);
        loopbackRequests.push(target);
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:3773/secret" },
        });
      }) as typeof fetch,
    });
    const loopbackFeed = await loopbackRedirectClient.fetchFeed();
    expect(loopbackFeed.source).toBe("offline");
    expect(loopbackRequests.some((url) => url.includes("127.0.0.1"))).toBe(false);

    // DNS rebinding / hostname resolving to metadata IP MUST be blocked BEFORE fetch (MAJOR-1).
    let dnsBlockedFetches = 0;
    const dnsRebindClient = new PatchlineClient({
      baseUrl: "https://rebind.example.com/feed",
      dnsLookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
      fetchImpl: (async () => {
        dnsBlockedFetches += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    const dnsFeed = await dnsRebindClient.fetchFeed();
    expect(dnsFeed.source).toBe("offline");
    expect(dnsFeed.error).toContain("blocked address");
    expect(dnsBlockedFetches).toBe(0);
  });
});
