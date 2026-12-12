import { describe, expect, it } from "vite-plus/test";

import { redirectMovedAppPath, shouldHandleAppLink } from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each([
    "alstead://",
    "alstead-dev://",
    "haven://",
    "haven:///",
    "haven-dev://",
    "haven-preview://",
  ])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "alstead://threads/env-1/thread-1",
    "haven://threads/env-1/thread-1",
    "haven://pair?pairingUrl=x",
    "haven-dev://settings/usage?tab=limits",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });

  it.each([
    "alstead://expo-development-client/?url=x",
    "haven://expo-development-client/?url=x",
    "haven://expo-sharing/anything",
  ])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each([
    "alstead://auth/callback?code=abc&state=xyz",
    "alstead-dev://auth/callback?code=abc",
    "alstead-preview://auth/callback",
  ])("leaves the sign-in redirect %s to the browser session", (url) => {
    expect(shouldHandleAppLink(url)).toBe(false);
  });
});

describe("redirectMovedAppPath", () => {
  it.each([
    ["connections", "settings/environments"],
    ["/connections", "/settings/environments"],
    ["connections/", "settings/environments"],
    ["connections/new", "settings/environment-new"],
    [
      "connections/new?pairingUrl=http%3A%2F%2Fhost%23code&autoConnect=1",
      "settings/environment-new?pairingUrl=http%3A%2F%2Fhost%23code&autoConnect=1",
    ],
  ])("sends the old environments path %s to Settings", (path, expected) => {
    expect(redirectMovedAppPath(path)).toBe(expected);
  });

  it.each(["", "new", "settings/environments", "connections-old", "threads/connections/x"])(
    "leaves %s alone",
    (path) => {
      expect(redirectMovedAppPath(path)).toBe(path);
    },
  );
});
