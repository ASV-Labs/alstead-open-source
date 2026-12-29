// Build-time Alstead identity baked into the desktop bundle. A "staging" build
// is Workshop compiled against staging Alstead (see
// docs/operations/staging-build.md): it badges itself "(staging)" and refuses
// the production update feed, so it can never silently replace a tester's
// release install with a staging one.
declare const __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__: string | undefined;

/** The only Alstead origin a staging build signs in with. */
export const STAGING_ALSTEAD_ORIGIN = "https://staging.alstead.asv-labs.com";

/**
 * True only when `authUrl` is staging Alstead. Anything else, including an
 * empty URL, production written any way, or an unparseable value, is not
 * staging: a release must never be mistaken for one and lose its updates.
 */
export function isStagingAlsteadAuthUrl(authUrl: string | undefined): boolean {
  const trimmed = authUrl?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return false;
  return new URL(trimmed).origin === STAGING_ALSTEAD_ORIGIN;
}

const buildAlsteadAuthUrl =
  typeof __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__ === "undefined"
    ? ""
    : __ALSTEAD_BUILD_ALSTEAD_AUTH_URL__;

/** Whether this bundle was built against staging Alstead. */
export const isStagingAlsteadBuild = isStagingAlsteadAuthUrl(buildAlsteadAuthUrl);
