import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  resolveCurrentOriginPairingUrl,
  resolveDesktopPairingUrl,
  resolveHostedPairingUrl,
} from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("uses hosted pairing URLs for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.example.test");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://preview.example.test/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });

  it("returns null instead of throwing for malformed endpoint URLs", () => {
    expect(resolveDesktopPairingUrl("", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("not-a-url", "PAIRCODE")).toBeNull();
    expect(resolveHostedPairingUrl("", "PAIRCODE")).toBeNull();
    expect(resolveHostedPairingUrl("not-a-url", "PAIRCODE")).toBeNull();
  });
});

describe("this page's own pairing link", () => {
  it("is offered from a page another client can open", () => {
    expect(resolveCurrentOriginPairingUrl("https://mac.tail0123.ts.net/settings", "PAIRCODE")).toBe(
      "https://mac.tail0123.ts.net/pair#token=PAIRCODE",
    );
    expect(resolveCurrentOriginPairingUrl("http://192.168.1.44:3773/settings", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("is never the desktop app's own scheme, which nothing outside the app can open", () => {
    expect(
      resolveCurrentOriginPairingUrl("haven://app/settings/connections", "PAIRCODE"),
    ).toBeNull();
    expect(resolveCurrentOriginPairingUrl("haven-dev://app/settings", "PAIRCODE")).toBeNull();
  });

  it("is never loopback, which no other device can reach", () => {
    expect(resolveCurrentOriginPairingUrl("http://127.0.0.1:3773/settings", "PAIRCODE")).toBeNull();
    expect(resolveCurrentOriginPairingUrl("http://localhost:3773/settings", "PAIRCODE")).toBeNull();
    expect(resolveCurrentOriginPairingUrl("http://[::1]:3773/settings", "PAIRCODE")).toBeNull();
  });

  it("is null rather than throwing for an unparseable page address", () => {
    expect(resolveCurrentOriginPairingUrl("not a url", "PAIRCODE")).toBeNull();
  });
});
