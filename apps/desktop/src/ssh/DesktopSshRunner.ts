import {
  cliArchiveDigestsForVersion,
  normalizeCliReleaseBaseUrl,
} from "@alstead/shared/cliRelease";
import type { RemoteT3RunnerOptions } from "@alstead/ssh/tunnel";

// Baked by apps/desktop/vite.config.ts from ALSTEAD_RELEASE_BASE_URL and the
// SHA256SUMS file named by ALSTEAD_RELEASE_SHA256SUMS_FILE. Both are empty in
// source builds and staging builds, so nothing is downloaded unless a release
// build was given a source on purpose.
declare const __ALSTEAD_BUILD_RELEASE_BASE_URL__: string | undefined;
declare const __ALSTEAD_BUILD_RELEASE_SHA256SUMS__: string | undefined;

export interface DesktopRuntimeRelease {
  readonly baseUrl: string;
  readonly sha256sums: string;
}

const buildTimeRuntimeRelease: DesktopRuntimeRelease = {
  baseUrl:
    typeof __ALSTEAD_BUILD_RELEASE_BASE_URL__ === "undefined"
      ? ""
      : __ALSTEAD_BUILD_RELEASE_BASE_URL__,
  sha256sums:
    typeof __ALSTEAD_BUILD_RELEASE_SHA256SUMS__ === "undefined"
      ? ""
      : __ALSTEAD_BUILD_RELEASE_SHA256SUMS__,
};

/**
 * How a desktop-managed SSH host gets its server. A release runs the exact
 * version this app is, from its self-contained archive, so the host needs
 * neither Node nor npm; when the build names a release source the host
 * downloads that version on first use, verified against the digests baked into
 * this app. Development points the host at a source checkout instead so the
 * two sides can be iterated together.
 */
export function resolveDesktopSshCliRunner(
  input: {
    readonly isDevelopment: boolean;
    readonly devRemoteEntryPath: string | undefined;
    readonly appVersion: string;
    readonly nodeEngineRange: string;
  },
  release: DesktopRuntimeRelease = buildTimeRuntimeRelease,
): RemoteT3RunnerOptions {
  if (input.isDevelopment && input.devRemoteEntryPath !== undefined) {
    return { nodeScriptPath: input.devRemoteEntryPath, nodeEngineRange: input.nodeEngineRange };
  }
  const releaseBaseUrl = normalizeCliReleaseBaseUrl(release.baseUrl);
  if (releaseBaseUrl === null) return { archiveVersion: input.appVersion };
  return {
    archiveVersion: input.appVersion,
    releaseBaseUrl,
    archiveSha256: cliArchiveDigestsForVersion(release.sha256sums, input.appVersion),
  };
}
