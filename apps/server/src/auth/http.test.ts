import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  EnvironmentAuthenticatedAuth,
  EnvironmentHttpApi,
} from "@alstead/contracts";
import { RelayClientTracer } from "@alstead/shared/relayTracing";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { HttpServerRequest } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { McpReachabilityProbeDeps } from "./mcpReachability.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(
    Layer.succeed(McpReachabilityProbeDeps, {
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            resource: "https://workshop.example.com/mcp",
            authorization_servers: ["https://workshop.example.com"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    }),
  ),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(Crypto.Crypto, crypto).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.tryPromise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("alstead_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^alstead_session_[^=]*=;.*Max-Age=0/),
          );
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^alstead_session_/);
          expect(restrictedCookies[0]).not.toContain("alstead_dev_session_");

          // Admin session can issue a scoped MCP client token (defaults to read-only, no-store).
          const mcpClientResponse = await environmentA.handler(
            postJson(
              "/api/auth/mcp-clients",
              { label: "Grokbot", ttlDays: 90 },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(mcpClientResponse.status).toBe(200);
          expect(mcpClientResponse.headers.get("cache-control")).toBe("no-store");
          const mcpClient = (await mcpClientResponse.json()) as {
            sessionId: string;
            label: string;
            access: string;
            token: string;
            expiresAt: string;
          };
          expect(mcpClient.label).toBe("Grokbot");
          expect(mcpClient.access).toBe("read-only");
          expect(mcpClient.token.length).toBeGreaterThan(20);

          // The MCP client token must NOT grant access to non-/mcp admin HTTP routes.
          const mcpOnAdminRoute = await environmentA.handler(
            new Request("http://127.0.0.1/api/auth/clients", {
              headers: { authorization: `Bearer ${mcpClient.token}` },
            }),
            requestContext,
          );
          expect(mcpOnAdminRoute.status).toBe(401);

          // A caller holding access:write + orchestration:read (without orchestration:write)
          // can issue a read-only MCP token, but cannot escalate to full-access.
          const limitedAdminPairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["access:write", "orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(limitedAdminPairingResponse.status).toBe(200);
          const limitedPairing = (await limitedAdminPairingResponse.json()) as {
            credential: string;
          };
          const limitedSessionResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: limitedPairing.credential }),
            requestContext,
          );
          expect(limitedSessionResponse.status).toBe(200);
          const limitedCookieHeader =
            limitedSessionResponse.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";

          const escalatedResponse = await environmentA.handler(
            postJson(
              "/api/auth/mcp-clients",
              { label: "Escalated Bot", access: "full-access" },
              { cookie: limitedCookieHeader },
            ),
            requestContext,
          );
          expect(escalatedResponse.status).toBe(403);

          const matchingReadOnlyResponse = await environmentA.handler(
            postJson(
              "/api/auth/mcp-clients",
              { label: "Reader Bot", access: "read-only" },
              { cookie: limitedCookieHeader },
            ),
            requestContext,
          );
          expect(matchingReadOnlyResponse.status).toBe(200);

          // Unauthenticated requests are rejected with 401.
          const unauthenticatedMcpIssue = await environmentA.handler(
            postJson("/api/auth/mcp-clients", { label: "Anonymous Bot" }),
            requestContext,
          );
          expect(unauthenticatedMcpIssue.status).toBe(401);

          // Malformed payloads (blank label, out-of-range ttlDays, invalid access) are rejected with 400.
          for (const invalidPayload of [
            { label: "   " },
            { label: "Bad TTL Zero", ttlDays: 0 },
            { label: "Bad TTL Large", ttlDays: 366 },
            { label: "Bad Access", access: "superadmin" },
          ]) {
            const invalidResponse = await environmentA.handler(
              postJson("/api/auth/mcp-clients", invalidPayload, { cookie: devCookieHeader }),
              requestContext,
            );
            expect(invalidResponse.status).toBe(400);
          }

          // Per-session rate limit caps burst token minting (20 per minute -> 21st returns 429).
          for (let attempt = 1; attempt < 20; attempt += 1) {
            const okResponse = await environmentA.handler(
              postJson(
                "/api/auth/mcp-clients",
                { label: `Burst Bot ${attempt}`, access: "read-only" },
                { cookie: limitedCookieHeader },
              ),
              requestContext,
            );
            expect(okResponse.status).toBe(200);
          }
          const rateLimitedResponse = await environmentA.handler(
            postJson(
              "/api/auth/mcp-clients",
              { label: "Burst Bot Overflow", access: "read-only" },
              { cookie: limitedCookieHeader },
            ),
            requestContext,
          );
          expect(rateLimitedResponse.status).toBe(429);
          expect(rateLimitedResponse.headers.get("retry-after")).toBeTruthy();

          // POST /api/auth/mcp-reachability requires authentication (401) and access:read (403).
          const unauthenticatedProbe = await environmentA.handler(
            postJson("/api/auth/mcp-reachability", { origin: "https://workshop.example.com" }),
            requestContext,
          );
          expect(unauthenticatedProbe.status).toBe(401);

          const forbiddenProbe = await environmentA.handler(
            postJson(
              "/api/auth/mcp-reachability",
              { origin: "https://workshop.example.com" },
              { cookie: limitedCookieHeader },
            ),
            requestContext,
          );
          expect(forbiddenProbe.status).toBe(403);

          // Invalid/non-https and loopback origins are rejected with 400 invalid_origin.
          for (const badOrigin of [
            "http://workshop.example.com",
            "https://127.0.0.1",
            "https://workshop.example.com/mcp",
          ]) {
            const invalidOriginRes = await environmentA.handler(
              postJson(
                "/api/auth/mcp-reachability",
                { origin: badOrigin },
                { cookie: devCookieHeader },
              ),
              requestContext,
            );
            expect(invalidOriginRes.status).toBe(400);
            expect(await invalidOriginRes.json()).toMatchObject({
              code: "invalid_request",
              reason: "invalid_origin",
            });
          }

          // Valid probe succeeds with 200 ready and enforces 15/min per-session rate limit.
          // (The 3 invalid origins above also consumed 3 quota slots from devCookieHeader.)
          for (let attempt = 1; attempt <= 12; attempt += 1) {
            const probeRes = await environmentA.handler(
              postJson(
                "/api/auth/mcp-reachability",
                { origin: "https://workshop.example.com" },
                { cookie: devCookieHeader },
              ),
              requestContext,
            );
            expect(probeRes.status).toBe(200);
            expect(await probeRes.json()).toMatchObject({ status: "ready", httpStatus: 200 });
          }
          const reachabilityRateLimited = await environmentA.handler(
            postJson(
              "/api/auth/mcp-reachability",
              { origin: "https://workshop.example.com" },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(reachabilityRateLimited.status).toBe(429);
          expect(reachabilityRateLimited.headers.get("retry-after")).toBeTruthy();
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("exports only verified Haven Connect requests", () =>
  Effect.gen(function* () {
    const productSpans: Array<string> = [];
    const localSpans: Array<string> = [];
    const collect = (into: Array<string>) =>
      Tracer.make({
        span: (options) => {
          into.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
    // "DPoP connect" is a Haven Connect session; any other DPoP token is rejected.
    const environmentAuth = {
      authenticateHttpRequest: (request: HttpServerRequest.HttpServerRequest) =>
        (request.headers.authorization === "DPoP forged"
          ? Effect.fail(
              new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic: "forged" }),
            )
          : Effect.succeed({
              sessionId: AuthSessionId.make("session-1"),
              subject:
                request.headers.authorization === "DPoP connect"
                  ? "cloud-connect"
                  : "cli-issued-session",
              method: "bearer-access-token" as const,
              scopes: ["orchestration:read" as const],
            })
        ).pipe(Effect.withSpan("EnvironmentAuth.authenticateHttpRequest")),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"];
    const middleware = yield* Layer.build(AuthHttp.layerAuthenticatedAuth).pipe(
      Effect.provideService(EnvironmentAuth.EnvironmentAuth, environmentAuth),
      Effect.map(Context.get(EnvironmentAuthenticatedAuth)),
    );
    const handle = (authorization: string) =>
      (
        middleware as unknown as (
          effect: Effect.Effect<void>,
        ) => Effect.Effect<void, Error, HttpServerRequest.HttpServerRequest>
      )(Effect.void.pipe(Effect.withSpan("environment.handler"))).pipe(
        Effect.ignore,
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://environment.example.test/api/orchestration/shell", {
              headers: {
                authorization,
                traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
              },
            }),
          ),
        ),
        Effect.provideService(RelayClientTracer, Option.some(collect(productSpans))),
        Effect.withTracer(collect(localSpans)),
      );

    yield* handle("DPoP connect");
    expect(productSpans).toEqual([
      "environment.relay.request",
      "EnvironmentAuth.authenticateHttpRequest",
      "environment.handler",
    ]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest"]);

    productSpans.length = 0;
    localSpans.length = 0;
    yield* handle("DPoP forged");
    expect(productSpans).toEqual([]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest"]);

    localSpans.length = 0;
    yield* handle("Bearer access-token");
    expect(productSpans).toEqual([]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest", "environment.handler"]);
  }).pipe(Effect.scoped),
);

it("prunes expired session keys and bounds map size in SlidingWindowRateLimiter", () => {
  const limiter = new AuthHttp.SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxPerWindow: 2,
    maxBuckets: 4,
  });

  expect(limiter.consume("session-a", 1_000)).toEqual({ allowed: true });
  expect(limiter.consume("session-b", 1_500)).toEqual({ allowed: true });
  expect(limiter.consume("session-c", 2_000)).toEqual({ allowed: true });
  expect(limiter.size).toBe(3);

  // After windowMs elapses, next consume sweeps expired session keys automatically.
  expect(limiter.consume("session-d", 65_000)).toEqual({ allowed: true });
  expect(limiter.size).toBe(1);

  // Under burst of many distinct keys within the same window, size never exceeds maxBuckets.
  for (let i = 0; i < 10; i += 1) {
    expect(limiter.consume(`burst-${i}`, 66_000 + i)).toEqual({ allowed: true });
  }
  expect(limiter.size).toBeLessThanOrEqual(4);

  // Backward clock jump resets lastSweepMs cleanly and clamps retryAfterSeconds to windowMs.
  const clockJumpLimiter = new AuthHttp.SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxPerWindow: 1,
    maxBuckets: 4,
  });
  expect(clockJumpLimiter.consume("session-x", 100_000)).toEqual({ allowed: true });
  // Clock jumps backward by 5 minutes: retryAfterSeconds must stay clamped to <= 60s.
  expect(clockJumpLimiter.consume("session-x", 10_000)).toEqual({
    allowed: false,
    retryAfterSeconds: 60,
  });
  // Later advancing forward by windowMs from the reset sweep still prunes expired keys.
  expect(clockJumpLimiter.consume("session-y", 200_000)).toEqual({ allowed: true });
  expect(clockJumpLimiter.size).toBe(1);
});
