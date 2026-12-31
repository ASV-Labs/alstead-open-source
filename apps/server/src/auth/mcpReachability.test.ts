import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  checkMcpReachability,
  isBlockedIpAddress,
  type PinnedProbeRequest,
} from "./mcpReachability.ts";

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];

describe("mcpReachability SSRF protection and probe classification", () => {
  it("blocks private, loopback, link-local, metadata, CGNAT, unspecified, and IPv4-mapped IPv6 addresses", () => {
    for (const blockedIp of [
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "169.254.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "100.64.0.1",
      "100.127.255.254",
      "0.0.0.0",
      "0.1.2.3",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "100::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:db8::1",
      "::ffff:0:127.0.0.1",
      "::ffff:0:93.184.216.34",
      "64:ff9b:1::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:172.16.0.1",
      "::ffff:192.168.1.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::10.0.0.1",
      "2002:0a00:0001::1",
    ]) {
      expect(isBlockedIpAddress(blockedIp), `expected ${blockedIp} to be blocked`).toBe(true);
    }

    for (const publicIp of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isBlockedIpAddress(publicIp), `expected ${publicIp} to be allowed`).toBe(false);
    }
  });

  it.effect(
    "rejects non-https origins, credentials, paths, queries, fragments, and blocked hosts before fetch",
    () =>
      Effect.gen(function* () {
        let fetchCalls = 0;
        const neverFetch: typeof fetch = async () => {
          fetchCalls += 1;
          return new Response(null, { status: 200 });
        };

        for (const invalidOrigin of [
          "http://workshop.example.com",
          "https://user:pass@workshop.example.com",
          "https://workshop.example.com/mcp",
          "https://workshop.example.com?foo=bar",
          "https://workshop.example.com#frag",
          "https://localhost",
          "https://sub.localhost",
          "https://box.local",
          "https://metadata.google.internal",
          "https://127.0.0.1",
          "https://169.254.169.254",
          "https://10.0.0.1",
          "https://172.16.0.1",
          "https://192.168.1.1",
          "https://100.64.0.1",
          "https://[::1]",
          "https://[fc00::1]",
          "https://[fe80::1]",
          "https://[::ffff:127.0.0.1]",
          "https://[::ffff:169.254.169.254]",
        ]) {
          const failure = yield* checkMcpReachability(invalidOrigin, {
            dnsLookup: PUBLIC_DNS,
            fetchImpl: neverFetch,
          }).pipe(Effect.flip);
          expect(failure._tag, `expected ${invalidOrigin} to fail`).toBe(
            "McpReachabilityInvalidOriginError",
          );
        }

        // DNS resolving to any blocked IP (even alongside a public IP) must be rejected before fetch.
        for (const blockedResolvedIp of [
          "127.0.0.1",
          "169.254.169.254",
          "10.0.0.1",
          "172.16.0.1",
          "192.168.1.1",
          "100.64.0.1",
          "::1",
          "fc00::1",
          "fe80::1",
          "::ffff:127.0.0.1",
          "::ffff:169.254.169.254",
        ]) {
          const failure = yield* checkMcpReachability("https://rebind.example.com", {
            dnsLookup: async () => [
              { address: "93.184.216.34", family: 4 },
              { address: blockedResolvedIp, family: blockedResolvedIp.includes(":") ? 6 : 4 },
            ],
            fetchImpl: neverFetch,
          }).pipe(Effect.flip);
          expect(failure._tag).toBe("McpReachabilityInvalidOriginError");
          expect(failure.message).not.toContain(blockedResolvedIp);
        }

        expect(fetchCalls).toBe(0);
      }),
  );

  it.effect("classifies 200 Workshop OAuth protected-resource metadata as ready", () =>
    Effect.gen(function* () {
      let seenUrl = "";
      let seenInit: RequestInit | undefined;
      const result = yield* checkMcpReachability("https://Workshop.Example.COM/", {
        dnsLookup: PUBLIC_DNS,
        fetchImpl: async (input, init) => {
          seenUrl = String(input);
          seenInit = init;
          return new Response(
            JSON.stringify({
              resource: "https://workshop.example.com/mcp",
              authorization_servers: ["https://workshop.example.com"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      expect(seenUrl).toBe("https://workshop.example.com/.well-known/oauth-protected-resource/mcp");
      expect(seenInit?.method).toBe("GET");
      expect(seenInit?.redirect).toBe("manual");
      expect(seenInit?.credentials).toBe("omit");
      expect(result).toEqual({
        status: "ready",
        checkedUrl: "https://workshop.example.com/.well-known/oauth-protected-resource/mcp",
        httpStatus: 200,
        detail: expect.any(String),
      });
    }),
  );

  it.effect(
    "classifies SSO/Cloudflare Access redirects and proxy 401/403 as blocked-by-proxy",
    () =>
      Effect.gen(function* () {
        const cfRedirect = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: {
                location: "https://myteam.cloudflareaccess.com/cdn-cgi/access/login/workshop",
              },
            }),
        });
        expect(cfRedirect).toMatchObject({
          status: "blocked-by-proxy",
          httpStatus: 302,
          exemptPaths: [
            "/mcp",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-authorization-server",
            "/oauth/mcp/*",
          ],
        });
        expect(cfRedirect.detail).toContain("Cloudflare Access");

        const cfForbidden = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response("Access denied", {
              status: 403,
              headers: { "cf-access-domain": "myteam.cloudflareaccess.com" },
            }),
        });
        expect(cfForbidden).toMatchObject({
          status: "blocked-by-proxy",
          httpStatus: 403,
          exemptPaths: [
            "/mcp",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-authorization-server",
            "/oauth/mcp/*",
          ],
        });
      }),
  );

  it.effect(
    "classifies non-Workshop 200 responses, oversized bodies, and 404/405 as wrong-target",
    () =>
      Effect.gen(function* () {
        const htmlResponse = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response("<html><body>Not Workshop</body></html>", { status: 200 }),
        });
        expect(htmlResponse).toMatchObject({ status: "wrong-target", httpStatus: 200 });

        const oversizedBody = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                padding: "x".repeat(32 * 1024),
                resource: "https://workshop.example.com/mcp",
                authorization_servers: ["https://workshop.example.com"],
              }),
              { status: 200 },
            ),
        });
        expect(oversizedBody).toMatchObject({ status: "wrong-target", httpStatus: 200 });

        for (const status of [404, 405]) {
          const res = yield* checkMcpReachability("https://workshop.example.com", {
            dnsLookup: PUBLIC_DNS,
            fetchImpl: async () => new Response("Not Found", { status }),
          });
          expect(res).toMatchObject({ status: "wrong-target", httpStatus: status });
        }
      }),
  );

  it.effect(
    "classifies 5xx, DNS failures, timeouts, and TLS errors as unreachable without leaking internals",
    () =>
      Effect.gen(function* () {
        const badGateway = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () => new Response("Bad Gateway", { status: 502 }),
        });
        expect(badGateway).toMatchObject({ status: "unreachable", httpStatus: 502 });

        const dnsFailure = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: async () => {
            throw new Error("ENOTFOUND 10.20.30.40 internal-resolver");
          },
        });
        expect(dnsFailure).toMatchObject({ status: "unreachable", httpStatus: null });
        expect(dnsFailure.detail).not.toContain("10.20.30.40");

        const timeoutError = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () => {
            const err = new Error("signal timed out");
            err.name = "TimeoutError";
            throw err;
          },
        });
        expect(timeoutError).toMatchObject({ status: "unreachable", httpStatus: null });
        expect(timeoutError.detail).toContain("Timed out");

        const tlsError = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () => {
            const cause = Object.assign(new Error("self-signed cert"), {
              code: "DEPTH_ZERO_SELF_SIGNED_CERT",
            });
            throw new TypeError("fetch failed", { cause });
          },
        });
        expect(tlsError).toMatchObject({ status: "unreachable", httpStatus: null });
        expect(tlsError.detail).toContain("TLS");
      }),
  );

  it.effect(
    "pins the validated DNS IP directly into the HTTPS transport without re-resolving DNS",
    () =>
      Effect.gen(function* () {
        let dnsCalls = 0;
        let seenRequest: PinnedProbeRequest | undefined;
        const result = yield* checkMcpReachability("https://Workshop.Example.COM:8443/", {
          dnsLookup: async (hostname) => {
            dnsCalls += 1;
            expect(hostname).toBe("workshop.example.com");
            return [{ address: "93.184.216.34", family: 4 }];
          },
          pinnedProbeImpl: async (request) => {
            seenRequest = request;
            return {
              status: 200,
              headers: new Headers({ "content-type": "application/json" }),
              body: JSON.stringify({
                resource: "https://workshop.example.com:8443/mcp",
                authorization_servers: ["https://workshop.example.com:8443"],
              }),
            };
          },
        });

        expect(dnsCalls).toBe(1);
        expect(seenRequest).toEqual({
          address: "93.184.216.34",
          family: 4,
          hostname: "workshop.example.com",
          hostHeader: "workshop.example.com:8443",
          port: 8443,
          path: "/.well-known/oauth-protected-resource/mcp",
          timeoutMs: 5_000,
          maxBodyBytes: 16 * 1024,
          isIpLiteral: false,
        });
        expect(result).toMatchObject({ status: "ready", httpStatus: 200 });
      }),
  );

  it.effect(
    "rejects http://localhost/mcp fallback metadata as wrong-target with actionable guidance",
    () =>
      Effect.gen(function* () {
        const result = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                resource: "http://localhost/mcp",
                authorization_servers: ["http://localhost"],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        });

        expect(result).toMatchObject({ status: "wrong-target", httpStatus: 200 });
        expect(result.detail).toContain("Public HTTPS origin");
        expect(result.detail).toContain("X-Forwarded-Proto: https");
      }),
  );

  it.effect(
    "handles aborted response body streams without defects and cancels exact-16KB streams",
    () =>
      Effect.gen(function* () {
        const abortedBodyResult = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  const err = new Error("body read timed out");
                  err.name = "TimeoutError";
                  controller.error(err);
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        });
        expect(abortedBodyResult).toMatchObject({ status: "unreachable", httpStatus: null });
        expect(abortedBodyResult.detail).toContain("Timed out");

        let cancelled = false;
        let pulled = 0;
        const exactCapResult = yield* checkMcpReachability("https://workshop.example.com", {
          dnsLookup: PUBLIC_DNS,
          fetchImpl: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  pulled += 1;
                  if (pulled <= 2) {
                    // Two 8 KB chunks hit the exact 16 KB cap without closing the stream.
                    controller.enqueue(new Uint8Array(8 * 1024).fill(0x61));
                  }
                },
                cancel() {
                  cancelled = true;
                },
              }),
              { status: 200, headers: { "content-type": "text/plain" } },
            ),
        });
        expect(cancelled).toBe(true);
        expect(exactCapResult).toMatchObject({ status: "wrong-target", httpStatus: 200 });
      }),
  );
});
