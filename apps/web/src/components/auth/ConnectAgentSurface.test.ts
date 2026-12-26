// @vitest-environment jsdom

import { describe, expect, it } from "vite-plus/test";

import { redirectsToThisComputer } from "./ConnectAgentSurface";

describe("redirectsToThisComputer", () => {
  it.each([
    "localhost",
    "localhost:3000",
    "127.0.0.1",
    "127.0.0.1:8080",
    "[::1]",
    "[::1]:8080",
    "::1",
  ])("returns true for loopback redirect host %j", (host) => {
    expect(redirectsToThisComputer(host)).toBe(true);
  });

  it.each(["example.com", "example.com:443", "fe80::1", "[2001:db8::1]"])(
    "returns false for non-loopback redirect host %j",
    (host) => {
      expect(redirectsToThisComputer(host)).toBe(false);
    },
  );

  it.each(["", "   ", "not a host", ":::", "[invalid", "evil.com:abc"])(
    "returns false without throwing for malformed redirect host %j",
    (host) => {
      expect(() => redirectsToThisComputer(host)).not.toThrow();
      expect(redirectsToThisComputer(host)).toBe(false);
    },
  );
});
