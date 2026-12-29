import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveDigestsForVersion,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseDownloadBaseUrl,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
  normalizeCliReleaseBaseUrl,
  normalizeCliReleaseSigningPublicKeys,
  parseChecksums,
  verifyCliReleaseChecksumsSignature,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("names archives by version and platform, zip only on Windows", () => {
    expect(cliArchiveFileName("1.2.3-preview.20260911.4", "linux-x64")).toBe(
      "alstead-1.2.3-preview.20260911.4-linux-x64.tar.gz",
    );
    expect(cliArchiveFileName("1.2.3", "win32-x64")).toBe("alstead-1.2.3-win32-x64.zip");
  });

  it("only maps platforms and architectures that have a release archive", () => {
    expect(cliArchivePlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(cliArchivePlatformKey("linux", "x64")).toBe("linux-x64");
    expect(cliArchivePlatformKey("win32", "x64")).toBe("win32-x64");
    // Node single-executables are unsupported on x64 macOS.
    expect(cliArchivePlatformKey("darwin", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "arm64")).toBe("linux-arm64");
    expect(cliArchivePlatformKey("win32", "arm64")).toBe("win32-arm64");
    expect(cliArchivePlatformKey("freebsd", "x64")).toBeUndefined();
    expect(cliArchivePlatformKey("linux", "ia32")).toBeUndefined();
  });

  it("downloads only from an explicitly configured release source", () => {
    expect(cliReleaseDownloadBaseUrl("1.2.3", undefined)).toBeNull();
    expect(cliReleaseDownloadBaseUrl("1.2.3", "  ")).toBeNull();
    expect(cliReleaseDownloadBaseUrl("1.2.3", "https://mirror.example/haven/")).toBe(
      "https://mirror.example/haven/v1.2.3",
    );
  });

  it("bakes only an https release source without credentials, query, or fragment", () => {
    expect(normalizeCliReleaseBaseUrl("https://alstead.asv-labs.com/workshop-runtime/")).toBe(
      "https://alstead.asv-labs.com/workshop-runtime",
    );
    expect(normalizeCliReleaseBaseUrl("  https://mirror.example  ")).toBe("https://mirror.example");
    for (const rejected of [
      undefined,
      "",
      "   ",
      "http://alstead.asv-labs.com/workshop-runtime/",
      "file:///opt/runtime",
      "https://user:secret@mirror.example/",
      "https://mirror.example/runtime/?token=1",
      "https://mirror.example/runtime/#v1",
      "not a url",
    ]) {
      expect(normalizeCliReleaseBaseUrl(rejected)).toBeNull();
    }
  });

  it("keeps only this version's archive digests from a release's SHA256SUMS", () => {
    const digests = cliArchiveDigestsForVersion(
      [
        `${"a".repeat(64)}  alstead-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *alstead-1.2.3-darwin-arm64.tar.gz`,
        `${"c".repeat(64)}  alstead-1.2.4-linux-arm64.tar.gz`,
        `${"d".repeat(64)}  alstead-1.2.3-linux-arm64.tar.gz.sig`,
      ].join("\n"),
      "1.2.3",
    );
    expect(digests).toEqual({ "linux-x64": "a".repeat(64), "darwin-arm64": "b".repeat(64) });
    expect(cliArchiveDigestsForVersion("", "1.2.3")).toEqual({});
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  alstead-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *alstead-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("alstead-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("alstead-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("derives the release channel from the version alone", () => {
    expect(cliReleaseChannelOf("1.2.3")).toBe("stable");
    expect(cliReleaseChannelOf("1.2.3-nightly.20260911.4")).toBe("nightly");
    expect(cliReleaseChannelOf("1.2.3-preview.20260911.4")).toBe("preview");
    // A prerelease that is not one of our trains is not silently a nightly.
    expect(cliReleaseChannelOf("1.2.3-rc.1")).toBe("stable");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("publishes no release index to discover newer versions from", () => {
    expect(cliReleaseIndexPageUrl(1)).toBeNull();
  });

  // RFC 8032 section 7.1 test 3; .github/scripts/test_release_mac_runtime.py signs with the same
  // vectors, so CI's signer and this verifier agree on the format.
  const spki = (hex: string) =>
    btoa(String.fromCharCode(...Buffer.from(`302a300506032b6570032100${hex}`, "hex")));
  const rfcKey = spki("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025");
  const otherKey = spki("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const rfcMessage = Uint8Array.from([0xaf, 0x82]);
  const rfcSignature = `${Buffer.from(
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    "hex",
  ).toString("base64")}\n`;

  it("accepts only Ed25519 public keys as release signing keys", () => {
    expect(normalizeCliReleaseSigningPublicKeys(undefined)).toBe("");
    expect(normalizeCliReleaseSigningPublicKeys(` ${rfcKey} , ${otherKey},${rfcKey}`)).toBe(
      `${rfcKey},${otherKey}`,
    );
    expect(normalizeCliReleaseSigningPublicKeys("not-a-key")).toBeNull();
    expect(normalizeCliReleaseSigningPublicKeys(`${rfcKey},${rfcKey.slice(4)}`)).toBeNull();
  });

  it("verifies a SHA256SUMS signature only with a trusted key and the exact bytes", async () => {
    const verify = (overrides: Partial<Parameters<typeof verifyCliReleaseChecksumsSignature>[0]>) =>
      verifyCliReleaseChecksumsSignature({
        checksums: rfcMessage,
        signatureText: rfcSignature,
        publicKeys: rfcKey,
        ...overrides,
      });
    expect(await verify({})).toBe(true);
    expect(await verify({ publicKeys: `${otherKey},${rfcKey}` })).toBe(true);
    expect(await verify({ publicKeys: otherKey })).toBe(false);
    expect(await verify({ publicKeys: "" })).toBe(false);
    expect(await verify({ checksums: Uint8Array.from([0xaf, 0x83]) })).toBe(false);
    expect(await verify({ signatureText: "not a signature" })).toBe(false);
  });
});
