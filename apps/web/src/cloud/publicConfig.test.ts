import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasAlsteadSignIn, hasCloudPublicConfig, resolvePhoneAppUrl } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("hasCloudPublicConfig", () => {
  it("has no cloud features without a relay and Sign in with Alstead", () => {
    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "");
    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "");
    expect(hasCloudPublicConfig()).toBe(false);

    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "https://relay.example.test");
    expect(hasCloudPublicConfig()).toBe(false);

    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "");
    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "https://alstead.example.test");
    expect(hasCloudPublicConfig()).toBe(false);

    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "https://relay.example.test");
    expect(hasCloudPublicConfig()).toBe(true);
  });

  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "https://alstead.example.test");
    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });
});

describe("hasAlsteadSignIn", () => {
  it("needs only the Alstead issuer, not a relay", () => {
    vi.stubEnv("VITE_ALSTEAD_RELAY_URL", "");
    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "");
    expect(hasAlsteadSignIn()).toBe(false);
    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "   ");
    expect(hasAlsteadSignIn()).toBe(false);

    vi.stubEnv("VITE_ALSTEAD_AUTH_URL", "https://staging.alstead.asv-labs.com");
    expect(hasAlsteadSignIn()).toBe(true);
    // Sign-in alone is not managed remote access.
    expect(hasCloudPublicConfig()).toBe(false);
  });
});

describe("resolvePhoneAppUrl", () => {
  it("is unset by default and accepts only an https link", () => {
    vi.stubEnv("VITE_ALSTEAD_PHONE_APP_URL", "");
    expect(resolvePhoneAppUrl()).toBeNull();
    vi.stubEnv("VITE_ALSTEAD_PHONE_APP_URL", "http://alstead.example.test/app");
    expect(resolvePhoneAppUrl()).toBeNull();
    vi.stubEnv("VITE_ALSTEAD_PHONE_APP_URL", "not a url");
    expect(resolvePhoneAppUrl()).toBeNull();

    vi.stubEnv("VITE_ALSTEAD_PHONE_APP_URL", " https://alstead.example.test/app ");
    expect(resolvePhoneAppUrl()).toBe("https://alstead.example.test/app");
  });
});
