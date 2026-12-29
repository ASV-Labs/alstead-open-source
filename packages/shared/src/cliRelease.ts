/**
 * Naming shared by the release workflow, the runtime installers, and
 * install scripts for the per-platform CLI archives attached to GitHub
 * Releases. Every consumer derives the same file names from a version and a
 * platform key, so a rename here is a release-breaking change.
 */

export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
/**
 * The release's Ed25519 signature over the exact bytes of `SHA256SUMS`: one
 * line holding the 64-byte signature in base64. Release CI writes it with the
 * `WORKSHOP_RUNTIME_SIGNING_KEY` secret.
 */
export const CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE = "SHA256SUMS.sig";
/**
 * The public keys a `SHA256SUMS` signature must verify with: base64 of each
 * key's DER SubjectPublicKeyInfo (`openssl pkey -pubout -outform DER | base64`),
 * comma separated so a key can be rotated. Release builds bake it beside
 * `ALSTEAD_RELEASE_BASE_URL`; a run-time value replaces the baked one.
 */
export const CLI_RELEASE_SIGNING_PUBLIC_KEY_ENV = "ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY";
/**
 * Where Workshop release archives are downloaded from. Source builds have no
 * default: without this, nothing downloads or installs a runtime and servers
 * do not offer remote updates. Release builds bake the same variable in at
 * build time (see scripts/lib/public-config.ts); the runtime value still wins.
 * Workshop's version numbers still match upstream T3 Code's, so a default
 * pointing at T3 Code's releases would silently install its binaries.
 */
export const CLI_RELEASE_BASE_URL_ENV = "ALSTEAD_RELEASE_BASE_URL";

/**
 * The archives a release attaches. Kept in step with the build_linux_cli
 * matrix, build_windows_arm64_cli, and the `cli_archive` rows in
 * .github/workflows/release.yml: a key here without a build there produces
 * download URLs that 404, and a build there without a key here is
 * unreachable from every installer.
 */
// No darwin-x64: Node single-executables are unsupported on x64 macOS (the
// SEA docs list macOS as arm64 only) and the binary segfaults on start.
export const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/**
 * The tar to extract a release archive with. Windows ships bsdtar in
 * System32, which reads both formats; a Git-for-Windows GNU tar earlier on
 * PATH cannot open the zip, so the system copy is named by absolute path.
 */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `alstead-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

/**
 * A release source a build may bake in: an absolute https URL with no
 * credentials, query, or fragment, without trailing slashes. Anything else is
 * null, so a typo can never become a plain-http or cross-origin download.
 */
export function normalizeCliReleaseBaseUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  return url.href.replace(/\/+$/u, "");
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

// Every Ed25519 SubjectPublicKeyInfo is this 12-byte header and the 32-byte key.
const ED25519_SPKI_PREFIX = [
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
] as const;

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value) || value.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The release signing public keys in `value` (see
 * {@link CLI_RELEASE_SIGNING_PUBLIC_KEY_ENV}), normalized and comma joined, or
 * null when any entry is not an Ed25519 key. Empty input is "".
 */
export function normalizeCliReleaseSigningPublicKeys(value: string | undefined): string | null {
  const entries = (value ?? "").split(/[\s,]+/u).filter((entry) => entry !== "");
  for (const entry of entries) {
    const der = decodeBase64(entry);
    if (
      der === null ||
      der.length !== ED25519_SPKI_PREFIX.length + 32 ||
      ED25519_SPKI_PREFIX.some((byte, index) => der[index] !== byte)
    ) {
      return null;
    }
  }
  return [...new Set(entries)].join(",");
}

/**
 * Whether `signatureText` (the contents of `SHA256SUMS.sig`) is a valid
 * Ed25519 signature over `checksums` by any of `publicKeys` (normalized, comma
 * joined). False for no keys and for a malformed signature or key.
 */
export async function verifyCliReleaseChecksumsSignature(input: {
  readonly checksums: Uint8Array;
  readonly signatureText: string;
  readonly publicKeys: string;
}): Promise<boolean> {
  const signature = decodeBase64(input.signatureText.trim());
  if (signature === null || signature.length !== 64) return false;
  const keys = normalizeCliReleaseSigningPublicKeys(input.publicKeys);
  if (!keys) return false;
  // A copy, so WebCrypto gets a plain ArrayBuffer view whatever the caller passed.
  const data = new Uint8Array(input.checksums);
  for (const entry of keys.split(",")) {
    const der = decodeBase64(entry);
    if (der === null) continue;
    try {
      const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, false, [
        "verify",
      ]);
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, signature, data)) {
        return true;
      }
    } catch {
      // An unusable key verifies nothing; try the next.
    }
  }
  return false;
}

/**
 * The digest of each of one version's archives, keyed by platform, from a
 * release's `SHA256SUMS`. Entries for other versions are ignored, so a build
 * that bakes the wrong release's sums verifies nothing rather than the wrong
 * bytes.
 */
export function cliArchiveDigestsForVersion(
  checksumsText: string,
  version: string,
): Partial<Record<CliArchivePlatformKey, string>> {
  const checksums = parseChecksums(checksumsText);
  const digests: Partial<Record<CliArchivePlatformKey, string>> = {};
  for (const key of CLI_ARCHIVE_PLATFORM_KEYS) {
    const digest = checksums.get(cliArchiveFileName(version, key));
    if (digest !== undefined && SHA256_HEX.test(digest)) digests[key] = digest;
  }
  return digests;
}

/** Directory that `<base>/v<version>/<asset>` lives under, or null with no release source. */
export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined,
): string | null {
  const base = baseUrl?.trim();
  return base ? `${base.replace(/\/+$/, "")}/v${version}` : null;
}

/**
 * Parses the `sha256sum` style checksum file attached to each release.
 * Lines are `<hex>  <file>`; a leading `*` marks binary mode and is ignored.
 */
export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

/** The release train a version was published on, derived from its prerelease tag. */
export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/**
 * One page of a GitHub list-releases endpoint, newest first, or null: Haven
 * publishes no release index, so nothing can discover a "newer" version.
 * Callers treat null as "updates unavailable".
 */
export function cliReleaseIndexPageUrl(_page: number): string | null {
  return null;
}

/**
 * Picks the newest version on a channel from the release index. Tags are
 * `v<version>`; the channel is decided by the same rule the runtime uses, so
 * a preview tag never satisfies a nightly lookup and vice versa. Drafts are
 * skipped because their assets are not downloadable.
 */
export function newestCliReleaseVersion(
  releases: ReadonlyArray<{
    readonly tag_name: string;
    readonly draft?: boolean | undefined;
  }>,
  channel: CliReleaseChannel,
): string | undefined {
  for (const release of releases) {
    if (release.draft) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined) continue;
    if (cliReleaseChannelOf(version) === channel) return version;
  }
  return undefined;
}
