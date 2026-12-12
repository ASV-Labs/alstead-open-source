/**
 * The verified https redirect for Sign in with Alstead, when the build sets one: an exact URL on the
 * Alstead issuer's origin that the app claims with Android App Links and iOS associated domains.
 * Null when unset. Throws for anything else, so a bad value never reaches the browser.
 */
export function verifiedRedirectFrom(raw: unknown, issuerOrigin: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw new Error("Invalid Alstead mobile redirect");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid Alstead mobile redirect");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== issuerOrigin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[A-Za-z0-9/_-]+$/.test(url.pathname) ||
    url.pathname.endsWith("/") ||
    url.href !== raw
  )
    throw new Error("Invalid Alstead mobile redirect");
  return url.href;
}

/**
 * What app.config adds for a verified redirect: the Android App Link intent filter (verified
 * against `/.well-known/assetlinks.json`) and the iOS associated domains (verified against
 * `/.well-known/apple-app-site-association`). ASWebAuthenticationSession completes an https
 * callback only when the app holds both `applinks:` and `webcredentials:` for the host.
 */
export function verifiedRedirectNativeConfig(redirect: string) {
  const url = new URL(redirect);
  return {
    androidIntentFilter: {
      action: "VIEW",
      autoVerify: true,
      data: [{ scheme: "https", host: url.host, path: url.pathname }],
      category: ["BROWSABLE", "DEFAULT"],
    },
    iosAssociatedDomains: [`applinks:${url.host}`, `webcredentials:${url.host}`],
  };
}

function isUnsetConfigField(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    // Expo Dev Server manifest serialization converts top-level `null` config fields into `{}`.
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}

export function resolveAlsteadAuthConfig(raw: unknown) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") throw new Error("Invalid Alstead authentication configuration");
  const value = raw as {
    issuer?: unknown;
    clientId?: unknown;
    redirectUri?: unknown;
    verifiedRedirectUri?: unknown;
  };
  // app.config always emits the section. The issuer is shared with the web and
  // desktop builds, so a build that sets it without a mobile client ID simply
  // has no sign-in on the phone.
  if (isUnsetConfigField(value.issuer) || isUnsetConfigField(value.clientId)) return null;
  try {
    const issuer = new URL(String(value.issuer));
    if (
      issuer.protocol !== "https:" ||
      issuer.pathname !== "/" ||
      issuer.search ||
      issuer.hash ||
      issuer.username ||
      issuer.password ||
      typeof value.clientId !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(value.clientId) ||
      typeof value.redirectUri !== "string" ||
      !/^alstead(?:-dev|-preview)?:\/\/auth\/callback$/.test(value.redirectUri)
    )
      throw new Error();
    const verifiedRedirectUri = verifiedRedirectFrom(
      isUnsetConfigField(value.verifiedRedirectUri) ? null : value.verifiedRedirectUri,
      issuer.origin,
    );
    return {
      issuer: issuer.origin,
      clientId: value.clientId,
      redirectUri: value.redirectUri,
      ...(verifiedRedirectUri ? { verifiedRedirectUri } : {}),
    };
  } catch {
    throw new Error("Invalid Alstead authentication configuration");
  }
}

/** The first iOS release whose ASWebAuthenticationSession can complete on an https callback. */
const IOS_HTTPS_CALLBACK = [17, 4] as const;

function iosSupportsHttpsCallback(version: string | number): boolean {
  const [major = 0, minor = 0] = String(version)
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  return (
    major > IOS_HTTPS_CALLBACK[0] ||
    (major === IOS_HTTPS_CALLBACK[0] && minor >= IOS_HTTPS_CALLBACK[1])
  );
}

/**
 * The redirect this device signs in with. The verified https redirect when the build has one and
 * the platform can receive it (Android, iOS 17.4+), otherwise the variant's own scheme.
 */
export function signInRedirect(
  config: { readonly redirectUri: string; readonly verifiedRedirectUri?: string },
  platform: { readonly os: string; readonly version: string | number },
): { readonly redirectUri: string; readonly preferUniversalLinks: boolean } {
  const verified = config.verifiedRedirectUri;
  if (
    verified &&
    (platform.os === "android" ||
      (platform.os === "ios" && iosSupportsHttpsCallback(platform.version)))
  ) {
    return { redirectUri: verified, preferUniversalLinks: platform.os === "ios" };
  }
  return { redirectUri: config.redirectUri, preferUniversalLinks: false };
}

/**
 * The redirect to retry an Android sign-in with after an attempt on the verified https redirect
 * ended without a result (`dismiss` or `cancel`). If App Links did not verify at install, or Chrome
 * kept a same-host navigation instead of handing it to the app, the browser tab stops on Alstead's
 * "return to the app" page and the user can only close it. The variant's scheme, which the client
 * registration also lists, reaches the app regardless. Null when there is nothing to fall back to.
 */
export function signInFallbackRedirect(
  config: { readonly redirectUri: string; readonly verifiedRedirectUri?: string },
  platform: { readonly os: string },
  attempt: { readonly redirectUri: string; readonly resultType: string },
): { readonly redirectUri: string; readonly preferUniversalLinks: false } | null {
  if (
    platform.os !== "android" ||
    !config.verifiedRedirectUri ||
    attempt.redirectUri !== config.verifiedRedirectUri ||
    (attempt.resultType !== "dismiss" && attempt.resultType !== "cancel")
  ) {
    return null;
  }
  return { redirectUri: config.redirectUri, preferUniversalLinks: false };
}
