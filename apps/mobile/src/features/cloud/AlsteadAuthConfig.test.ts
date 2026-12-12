import { describe, it, expect } from "vite-plus/test";
import {
  resolveAlsteadAuthConfig,
  signInFallbackRedirect,
  signInRedirect,
  verifiedRedirectFrom,
  verifiedRedirectNativeConfig,
} from "./AlsteadAuthConfig";
describe("Alstead mobile provider boundary", () => {
  const valid = {
    issuer: "https://alstead.example.test",
    clientId: "mobile",
    redirectUri: "alstead-dev://auth/callback",
  };
  it("has no sign-in unless both the issuer and the mobile client ID are set", () => {
    expect(resolveAlsteadAuthConfig(undefined)).toBeNull();
    expect(
      resolveAlsteadAuthConfig({ issuer: null, clientId: null, redirectUri: valid.redirectUri }),
    ).toBeNull();
    // The issuer alone is what a web or desktop build sets.
    expect(resolveAlsteadAuthConfig({ ...valid, clientId: null })).toBeNull();
    expect(resolveAlsteadAuthConfig({ ...valid, issuer: null })).toBeNull();
    // Expo Dev Server manifest serialization can coerce `null` fields to `{}`.
    expect(
      resolveAlsteadAuthConfig({ issuer: {}, clientId: {}, redirectUri: valid.redirectUri }),
    ).toBeNull();
  });
  it("rejects insecure, credential-bearing or mismatched registration", () => {
    for (const change of [
      { issuer: "http://alstead.example.test" },
      { issuer: "https://a@alstead.example.test" },
      { issuer: "https://alstead.example.test/other" },
      { redirectUri: "other://auth/callback" },
      { clientId: "invalid/client" },
    ])
      expect(() => resolveAlsteadAuthConfig({ ...valid, ...change })).toThrow();
  });
  it("selects only the configured exact origin and app callback", () => {
    expect(resolveAlsteadAuthConfig(valid)).toEqual(valid);
  });
  it("accepts a verified https redirect only on the issuer's origin with a plain path", () => {
    const verifiedRedirectUri = "https://alstead.example.test/connect/callback/mobile";
    expect(resolveAlsteadAuthConfig({ ...valid, verifiedRedirectUri })).toEqual({
      ...valid,
      verifiedRedirectUri,
    });
    // Unset keeps today's scheme-only config.
    expect(resolveAlsteadAuthConfig({ ...valid, verifiedRedirectUri: null })).toEqual(valid);
    for (const bad of [
      "http://alstead.example.test/connect/callback/mobile",
      "https://other.example.test/connect/callback/mobile",
      "https://alstead.example.test/connect/callback/mobile?x=1",
      "https://alstead.example.test/connect/callback/mobile#x",
      "https://user@alstead.example.test/connect/callback/mobile",
      "https://alstead.example.test/",
      "https://alstead.example.test/connect/callback/",
      "alstead://auth/callback",
    ]) {
      expect(() => verifiedRedirectFrom(bad, "https://alstead.example.test"), bad).toThrow();
      expect(() => resolveAlsteadAuthConfig({ ...valid, verifiedRedirectUri: bad })).toThrow();
    }
  });
  it("claims the verified redirect's exact host and path on Android and iOS", () => {
    expect(
      verifiedRedirectNativeConfig("https://alstead.example.test/connect/callback/mobile"),
    ).toEqual({
      androidIntentFilter: {
        action: "VIEW",
        autoVerify: true,
        data: [{ scheme: "https", host: "alstead.example.test", path: "/connect/callback/mobile" }],
        category: ["BROWSABLE", "DEFAULT"],
      },
      // ASWebAuthenticationSession's https callback needs both entries.
      iosAssociatedDomains: [
        "applinks:alstead.example.test",
        "webcredentials:alstead.example.test",
      ],
    });
  });
  it("signs in through the verified redirect where the platform can receive it", () => {
    const scheme = { redirectUri: valid.redirectUri, preferUniversalLinks: false };
    const verifiedRedirectUri = "https://alstead.example.test/connect/callback/mobile";
    const config = { redirectUri: valid.redirectUri, verifiedRedirectUri };
    expect(signInRedirect(config, { os: "android", version: 34 })).toEqual({
      redirectUri: verifiedRedirectUri,
      preferUniversalLinks: false,
    });
    expect(signInRedirect(config, { os: "ios", version: "17.4" })).toEqual({
      redirectUri: verifiedRedirectUri,
      preferUniversalLinks: true,
    });
    expect(signInRedirect(config, { os: "ios", version: "18.0.1" }).redirectUri).toBe(
      verifiedRedirectUri,
    );
    // ASWebAuthenticationSession cannot finish on an https callback before iOS 17.4.
    expect(signInRedirect(config, { os: "ios", version: "17.3.1" })).toEqual(scheme);
    expect(
      signInRedirect({ redirectUri: valid.redirectUri }, { os: "android", version: 34 }),
    ).toEqual(scheme);
  });
});

describe("Android sign-in fallback from the verified https redirect", () => {
  const config = {
    redirectUri: "alstead://auth/callback",
    verifiedRedirectUri: "https://alstead.example.test/connect/callback/mobile",
  };
  const android = { os: "android" };

  it("retries with the scheme when the https attempt ends without a result", () => {
    for (const resultType of ["dismiss", "cancel"])
      expect(
        signInFallbackRedirect(config, android, {
          redirectUri: config.verifiedRedirectUri,
          resultType,
        }),
      ).toEqual({ redirectUri: "alstead://auth/callback", preferUniversalLinks: false });
  });

  it("does not retry a sign-in that finished, failed with an answer, or already used the scheme", () => {
    for (const resultType of ["success", "error", "locked"])
      expect(
        signInFallbackRedirect(config, android, {
          redirectUri: config.verifiedRedirectUri,
          resultType,
        }),
      ).toBeNull();
    // The fallback attempt itself never falls back again, so it is one retry at most.
    expect(
      signInFallbackRedirect(config, android, {
        redirectUri: config.redirectUri,
        resultType: "dismiss",
      }),
    ).toBeNull();
  });

  it("leaves iOS and builds without a verified redirect alone", () => {
    expect(
      signInFallbackRedirect(
        config,
        { os: "ios" },
        {
          redirectUri: config.verifiedRedirectUri,
          resultType: "cancel",
        },
      ),
    ).toBeNull();
    expect(
      signInFallbackRedirect({ redirectUri: config.redirectUri }, android, {
        redirectUri: config.redirectUri,
        resultType: "dismiss",
      }),
    ).toBeNull();
  });
});
