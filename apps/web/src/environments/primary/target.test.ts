import { describe, expect, it } from "vite-plus/test";

import { isLoopbackHostname } from "./target";

describe("isLoopbackHostname", () => {
  it.each([
    "127.0.0.1",
    "127.0.0.2",
    "127.1",
    "127.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "::",
    "[::]",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "[0:0:0:0:0:0:0:1]",
    "::ffff:127.0.0.1",
    "[::ffff:127.0.0.2]",
    "::ffff:7f00:1",
    "[::ffff:7fff:ffff]",
    "localhost",
    "localhost.",
    "LOCALHOST.",
    "  localhost.  ",
    "sub.localhost",
    "a.b.localhost.",
    "APP.LOCALHOST",
  ])("recognizes %j as loopback", (hostname) => {
    expect(isLoopbackHostname(hostname)).toBe(true);
  });

  it.each([
    "",
    "127.256.0.1",
    "127.01.0.1",
    "127.0.0.1.evil.com",
    "localhost..",
    "localhost.evil.com",
    ".localhost",
    "evil-localhost",
    "::2",
    "::ffff:192.168.1.1",
    "::ffff:c0a8:101",
    "::ffff:127.01.0.1",
    "1::2::3",
    "128.0.0.1",
    "192.168.1.1",
    "example.com",
  ])("rejects %j as non-loopback", (hostname) => {
    expect(isLoopbackHostname(hostname)).toBe(false);
  });
});
