import { describe, expect, it, vi } from "vite-plus/test";

import { hasAlsteadSignIn, hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

const alstead = {
  issuer: "https://alstead.example.test",
  clientId: "workshop-mobile",
  redirectUri: "alstead://auth/callback",
};

describe("resolveCloudPublicConfig", () => {
  it("returns no cloud configuration for an unconfigured build", () => {
    expect(resolveCloudPublicConfig({})).toEqual({ relay: { url: null } });
  });

  it("normalizes statically injected cloud configuration", () => {
    expect(resolveCloudPublicConfig({ relay: { url: " https://relay.example.test/// " } })).toEqual(
      { relay: { url: "https://relay.example.test" } },
    );
  });

  it("rejects an insecure relay URL", () => {
    expect(resolveCloudPublicConfig({ relay: { url: "http://relay.example.test" } }).relay).toEqual(
      { url: null },
    );
  });

  it("carries no trace export settings, even if a build still supplies them", () => {
    expect(
      resolveCloudPublicConfig({
        relay: { url: "https://relay.example.test" },
        observability: { tracesUrl: "https://api.axiom.co/v1/traces", tracesToken: "t" },
      } as Parameters<typeof resolveCloudPublicConfig>[0]),
    ).toEqual({ relay: { url: "https://relay.example.test" } });
  });
});

describe("Sign in with Alstead and managed remote access", () => {
  it("is a pairing-only app without any cloud configuration", () => {
    expect(hasAlsteadSignIn({})).toBe(false);
    expect(hasCloudPublicConfig({})).toBe(false);
  });

  it("offers sign-in without a relay, and the computer list only with one", () => {
    expect(hasAlsteadSignIn({ alstead })).toBe(true);
    expect(hasCloudPublicConfig({ alstead })).toBe(false);
    expect(hasCloudPublicConfig({ alstead, relay: { url: "https://relay.example.test" } })).toBe(
      true,
    );
  });

  it("does not offer remote access with a relay but no sign-in", () => {
    expect(hasCloudPublicConfig({ relay: { url: "https://relay.example.test" } })).toBe(false);
  });

  it("turns sign-in off instead of crashing on a malformed build value", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(hasAlsteadSignIn({ alstead: { ...alstead, issuer: "http://insecure.example" } })).toBe(
      false,
    );
    consoleError.mockRestore();
  });
});
