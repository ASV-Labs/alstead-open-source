import { assert, describe, it } from "@effect/vitest";

import { resolveDesktopSshCliRunner } from "./DesktopSshRunner.ts";

const RELEASE = {
  isDevelopment: false,
  devRemoteEntryPath: undefined,
  appVersion: "1.1.11",
  nodeEngineRange: ">=24",
} as const;

const SUMS = [
  `${"a".repeat(64)}  alstead-1.1.11-linux-x64.tar.gz`,
  `${"b".repeat(64)}  alstead-1.1.11-linux-arm64.tar.gz`,
  `${"c".repeat(64)}  alstead-1.1.11-darwin-arm64.tar.gz`,
  `${"d".repeat(64)}  alstead-1.1.10-linux-x64.tar.gz`,
].join("\n");

describe("resolveDesktopSshCliRunner", () => {
  it("passes the baked release source and this version's digests to the host", () => {
    const runner = resolveDesktopSshCliRunner(RELEASE, {
      baseUrl: "https://alstead.asv-labs.com/workshop-runtime/",
      sha256sums: SUMS,
    });
    assert.deepEqual(runner, {
      archiveVersion: "1.1.11",
      releaseBaseUrl: "https://alstead.asv-labs.com/workshop-runtime",
      archiveSha256: {
        "darwin-arm64": "c".repeat(64),
        "linux-arm64": "b".repeat(64),
        "linux-x64": "a".repeat(64),
      },
    });
  });

  it("downloads nothing in a build without a release source", () => {
    assert.deepEqual(resolveDesktopSshCliRunner(RELEASE, { baseUrl: "", sha256sums: SUMS }), {
      archiveVersion: "1.1.11",
    });
    // A source that is not plain https is treated as none rather than trusted.
    assert.deepEqual(
      resolveDesktopSshCliRunner(RELEASE, {
        baseUrl: "http://alstead.asv-labs.com/workshop-runtime/",
        sha256sums: SUMS,
      }),
      { archiveVersion: "1.1.11" },
    );
  });

  it("passes no digests when the baked sums are for another version", () => {
    const runner = resolveDesktopSshCliRunner(
      { ...RELEASE, appVersion: "1.2.0" },
      { baseUrl: "https://alstead.asv-labs.com/workshop-runtime", sha256sums: SUMS },
    );
    assert.deepEqual(runner.archiveSha256, {});
  });

  it("runs a source checkout in development", () => {
    assert.deepEqual(
      resolveDesktopSshCliRunner(
        { ...RELEASE, isDevelopment: true, devRemoteEntryPath: "/src/apps/server/dist/bin.mjs" },
        { baseUrl: "https://alstead.asv-labs.com/workshop-runtime", sha256sums: SUMS },
      ),
      { nodeScriptPath: "/src/apps/server/dist/bin.mjs", nodeEngineRange: ">=24" },
    );
  });
});
