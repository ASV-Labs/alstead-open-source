import { describe, expect, it } from "@effect/vitest";

import {
  assertStrictLoopbackUrl,
  isRedirectFetchError,
  isStrictLoopbackUrl,
  validateStrictLoopbackUrl,
} from "./loopbackUrl.ts";

describe("loopbackUrl strict shared validator (F-23)", () => {
  it("accepts canonical credential-free HTTP(S) loopback URLs", () => {
    for (const valid of [
      "http://127.0.0.1:11434",
      "http://127.0.0.1:11434/v1",
      "http://127.0.0.2:8080/v1",
      "http://localhost:11434",
      "http://LOCALHOST:11434/v1",
      "http://[::1]:11434/v1",
      "http://[0:0:0:0:0:0:0:1]:11434/v1",
      "https://127.0.0.1:8443/v1",
    ]) {
      expect(isStrictLoopbackUrl(valid), valid).toBe(true);
      expect(() => assertStrictLoopbackUrl(valid)).not.toThrow();
    }
  });

  it("rejects non-loopback hosts, userinfo, IPv4-mapped IPv6, non-HTTP(S) schemes, and query/hash smuggling", () => {
    const rejected: ReadonlyArray<readonly [string, string]> = [
      ["https://api.openai.com/v1", "non_loopback_host"],
      ["https://api.anthropic.com/v1", "non_loopback_host"],
      ["http://192.168.1.42:11434/v1", "non_loopback_host"],
      ["http://10.0.0.5:11434/v1", "non_loopback_host"],
      ["http://169.254.169.254/latest/meta-data", "non_loopback_host"],
      ["http://0.0.0.0:11434/v1", "non_loopback_host"],
      ["http://[::]:11434/v1", "non_loopback_host"],
      ["http://[::ffff:169.254.169.254]:80/v1", "non_loopback_host"],
      ["http://[::ffff:127.0.0.1]:11434/v1", "non_loopback_host"],
      ["http://[::ffff:7f00:1]:11434/v1", "non_loopback_host"],
      ["http://localhost.evil.com:11434/v1", "non_loopback_host"],
      ["http://127.0.0.1.nip.io:11434/v1", "non_loopback_host"],
      ["http://user:pass@127.0.0.1:11434/v1", "credentials_forbidden"],
      ["http://user@localhost:11434/v1", "credentials_forbidden"],
      ["http://:secret@127.0.0.1:11434/v1", "credentials_forbidden"],
      ["file:///etc/passwd", "invalid_protocol"],
      ["ftp://127.0.0.1:21/v1", "invalid_protocol"],
      ["ws://127.0.0.1:11434/v1", "invalid_protocol"],
      ["http://127.0.0.1:11434/v1?redirect=https://evil.test", "query_or_hash_forbidden"],
      ["http://127.0.0.1:11434/v1#frag", "query_or_hash_forbidden"],
      ["", "invalid_url"],
      ["not-a-url", "invalid_url"],
    ];

    for (const [url, expectedReason] of rejected) {
      const result = validateStrictLoopbackUrl(url);
      expect(result.ok, url).toBe(false);
      if (!result.ok) {
        expect(result.reason, url).toBe(expectedReason);
      }
      expect(isStrictLoopbackUrl(url), url).toBe(false);
      expect(() => assertStrictLoopbackUrl(url), url).toThrow();
    }
  });

  it("detects redirect fetch errors across direct messages and nested cause chains", () => {
    expect(isRedirectFetchError(new TypeError("unexpected redirect"))).toBe(true);
    expect(
      isRedirectFetchError(
        new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
      ),
    ).toBe(true);
    expect(isRedirectFetchError(new Error("ECONNREFUSED"))).toBe(false);
    expect(isRedirectFetchError(null)).toBe(false);
  });
});
