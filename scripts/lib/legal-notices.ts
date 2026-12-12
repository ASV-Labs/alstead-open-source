import {
  decodeThirdPartyLicenseManifest,
  formatLicenseBundles,
  type ThirdPartyLicenseManifest,
} from "@t3tools/shared/thirdPartyLicenses";

/**
 * Files the desktop build places in the app's resources folder
 * (Contents/Resources on macOS) so every package carries the MIT licence
 * text and the third-party notices outside app.asar.
 */
export const LEGAL_RESOURCE_FILE_NAMES = {
  license: "LICENSE.txt",
  notices: "THIRD-PARTY-NOTICES.txt",
  manifest: "third-party-licenses.json",
} as const;

/** Staging directory, relative to the electron-builder project root. */
export const LEGAL_RESOURCE_STAGE_DIR = "apps/desktop/prod-resources/legal";

const RULE = "=".repeat(78);
const THIN_RULE = "-".repeat(78);

/**
 * Renders the generated licence manifest as plain text. The manifest comes
 * from the web build (third-party-licenses.config.json plus the installed
 * dependency closure), so the text always matches what Settings shows.
 */
export function renderThirdPartyNoticesText(manifestInput: unknown): string {
  const manifest: ThirdPartyLicenseManifest = decodeThirdPartyLicenseManifest(manifestInput);
  const lines = [
    "Alstead Workshop: third-party software notices",
    "",
    "Alstead Workshop is a fork of T3 Code, which is released under the MIT licence;",
    "its text is in LICENSE.txt beside this file and is repeated below. This file lists",
    `the ${String(manifest.entries.length)} components the app includes, with each licence and notice.`,
    "The same list is in Settings > General > Open source licenses.",
    "",
  ];
  for (const entry of manifest.entries) {
    lines.push(
      RULE,
      entry.version ? `${entry.name} ${entry.version}` : entry.name,
      `Licence: ${entry.license}`,
      ...(entry.sourceUrl ? [`Source: ${entry.sourceUrl}`] : []),
      `Included in: ${formatLicenseBundles(entry.bundles)}`,
      THIN_RULE,
      entry.noticeText.trim(),
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}
