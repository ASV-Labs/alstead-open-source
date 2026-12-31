import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeScopes,
  type AuthCreatePairingCredentialInput,
  EnvironmentHttpApi,
  ServerSettingsError,
} from "@alstead/contracts";
import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import * as McpOAuthHttp from "./mcpOAuthHttp.ts";
import { resolveAllowedOAuthOrigins } from "./mcpOAuthOrigin.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";

class AuthTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" });
const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
// Each router gets its own database; the capture hands that router's EnvironmentAuth to its test.
const makeLayerRoutes = (capture: (auth: EnvironmentAuth.EnvironmentAuth["Service"]) => void) =>
  Layer.mergeAll(
    Layer.effectDiscard(
      EnvironmentAuth.EnvironmentAuth.pipe(Effect.tap((auth) => Effect.sync(() => capture(auth)))),
    ),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
  ).pipe(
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
const ORIGIN = "https://box.example.ts.net";
let previousAllowedOAuthOrigins: string | undefined;
beforeAll(() => {
  previousAllowedOAuthOrigins = process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS;
  process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS = ORIGIN;
});
afterAll(() => {
  if (previousAllowedOAuthOrigins === undefined) {
    delete process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS;
  } else {
    process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS = previousAllowedOAuthOrigins;
  }
});
const REDIRECT = "http://localhost/callback";
const verifier = "a".repeat(43) + "-verifier-for-tests";
/** base64url(SHA-256(verifier)), the S256 challenge for `verifier`. */
const challenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";

/** Requests as they arrive behind an https proxy: plain http with the public Host. */
const at = (path: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1${path}`, {
    ...init,
    headers: { host: "box.example.ts.net", "x-forwarded-proto": "https", ...init?.headers },
  });
const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});

type Handler = (request: Request) => Effect.Effect<Response>;

const withRoutes = <A, E>(
  use: (handler: Handler, auth: EnvironmentAuth.EnvironmentAuth["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const context = Context.make(Crypto.Crypto, crypto);
    let routerAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
    const layerRoutes = makeLayerRoutes((auth) => {
      routerAuth = auth;
    });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (web) =>
        Effect.gen(function* () {
          const handler: Handler = (request) => Effect.promise(() => web.handler(request, context));
          // The router builds its layer on first request; a metadata read warms it.
          yield* handler(at("/.well-known/oauth-authorization-server"));
          return yield* use(handler, routerAuth!);
        }),
      (web) => Effect.promise(() => web.dispose()),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>);

const postJson = (path: string, body: unknown, cookie?: string) =>
  at(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: encodeJson(body),
  });

/** What the approval page posts: the agent's request plus the user's choice. */
const decide = (
  handler: Handler,
  authorization: Record<string, string>,
  decision: Record<string, string>,
  cookie?: string,
) =>
  handler(postJson("/oauth/mcp/decision", { authorization, decision }, cookie)).pipe(
    Effect.flatMap((response) =>
      json<{ redirectTo?: string; message?: string }>(response).pipe(
        Effect.map((payload) => ({ status: response.status, ...payload })),
      ),
    ),
  );

const register = (handler: Handler, redirect = REDIRECT) =>
  handler(
    at("/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeJson({
        client_name: "Claude Code",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );

const registeredClientId = (handler: Handler) =>
  register(handler).pipe(
    Effect.flatMap((response) => json<{ client_id: string }>(response)),
    Effect.map((body) => body.client_id),
  );

const authorizeParams = (clientId: string, redirect = "http://localhost:51234/callback") => ({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "state-1",
  resource: `${ORIGIN}/mcp`,
});

it.live("derives discovery metadata from the origin the client reached", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const resource = yield* handler(at("/.well-known/oauth-protected-resource/mcp"));
      expect(yield* json<unknown>(resource)).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
      });
      const server = yield* json<unknown>(
        yield* handler(at("/.well-known/oauth-authorization-server")),
      );
      expect(server).toMatchObject({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/mcp/authorize`,
        token_endpoint: `${ORIGIN}/oauth/mcp/token`,
        registration_endpoint: `${ORIGIN}/oauth/mcp/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }),
  ),
);

it.live("registers loopback and https clients and never redirects for an unverified client", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      for (const refused of [
        "http://bot.example/callback",
        "https://user:pass@bot.example/callback",
        "https://bot.example/callback#",
        "http://localhost/callback#",
        "javascript:alert(1)",
      ]) {
        const response = yield* register(handler, refused);
        expect(response.status).toBe(400);
        expect(yield* json<unknown>(response)).toMatchObject({ error: "invalid_redirect_uri" });
      }

      const registered = yield* register(handler);
      expect(registered.status).toBe(201);
      const { client_id: clientId } = (yield* json<unknown>(registered)) as { client_id: string };

      const forged = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(authorizeParams(`${clientId.split(".")[0]}.forged`))}`,
        ),
      );
      expect(forged.status).toBe(400);
      expect(forged.headers.get("location")).toBeNull();

      const unregistered = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(
            authorizeParams(clientId, "http://localhost:51234/elsewhere"),
          )}`,
        ),
      );
      expect(unregistered.status).toBe(400);
      expect(unregistered.headers.get("location")).toBeNull();

      // A valid request is handed to the web app's approval page, query intact.
      const query = new URLSearchParams(authorizeParams(clientId)).toString();
      const handoff = yield* handler(at(`/oauth/mcp/authorize?${query}`));
      expect(handoff.status).toBe(302);
      expect(handoff.headers.get("location")).toBe(`/connect-agent?${query}`);
      const details = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(clientId)),
      ).pipe(Effect.flatMap(json<Record<string, unknown>>));
      expect(details).toEqual({
        clientName: "Claude Code",
        redirectHost: "localhost:51234",
        environmentHost: "box.example.ts.net",
      });

      // The approval endpoints re-check the request: a forged client gets a message, not a URL.
      const forgedDetails = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(`${clientId.split(".")[0]}.forged`)),
      );
      expect(forgedDetails.status).toBe(400);
      expect(yield* json<Record<string, unknown>>(forgedDetails)).not.toHaveProperty("redirectTo");
    }),
  ),
);

it.live("signs in with a pairing code and issues a token only /mcp accepts", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);

      const wrongCode = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: "nope",
      });
      expect(wrongCode.status).toBe(400);
      expect(wrongCode.message).toContain("unknown, expired, or already used");

      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: pairing.credential,
      });
      expect(approved.status).toBe(200);
      const callback = new URL(approved.redirectTo!);
      expect(callback.origin).toBe("http://localhost:51234");
      expect(callback.searchParams.get("state")).toBe("state-1");
      expect(callback.searchParams.get("iss")).toBe(ORIGIN);
      const code = callback.searchParams.get("code")!;

      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        );
      const tokenResponse = yield* exchange(verifier);
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as {
        access_token: string;
        scope: string;
      };
      expect(token.scope).toBe("orchestration:read orchestration:operate");

      // Codes are single use.
      expect((yield* exchange(verifier)).status).toBe(400);

      const client = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(client).toMatchObject({ label: "Claude Code", access: "auto" });

      // The same token is refused by the rest of the environment.
      const session = yield* handler(
        at("/api/auth/session", { headers: { authorization: `Bearer ${token.access_token}` } }),
      );
      expect(yield* json<unknown>(session)).toMatchObject({ authenticated: false });
      const ticket = yield* handler(
        at("/api/auth/websocket-ticket", {
          method: "POST",
          headers: { authorization: `Bearer ${token.access_token}` },
        }),
      );
      expect(ticket.status).toBe(401);
    }),
  ),
);

it.live("signs in a hosted agent with an https callback that asked for a client secret", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const callbackUrl = "https://bot.example/oauth/callback";
      const registered = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            client_name: "Hosted bot",
            redirect_uris: [callbackUrl],
            token_endpoint_auth_method: "client_secret_post",
          }),
        }),
      );
      expect(registered.status).toBe(201);
      const client = (yield* json<unknown>(registered)) as {
        client_id: string;
        token_endpoint_auth_method: string;
      };
      // Registered as a public client: PKCE, not a secret, proves it at the token endpoint.
      expect(client.token_endpoint_auth_method).toBe("none");

      const params = authorizeParams(client.client_id, callbackUrl);
      const details = yield* handler(postJson("/oauth/mcp/approval", params)).pipe(
        Effect.flatMap(json<Record<string, unknown>>),
      );
      expect(details).toMatchObject({ clientName: "Hosted bot", redirectHost: "bot.example" });

      const pairing = yield* auth.issuePairingCredential();
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const callback = new URL(approved.redirectTo!);
      expect(`${callback.origin}${callback.pathname}`).toBe(callbackUrl);

      const tokenResponse = yield* handler(
        at(
          "/oauth/mcp/token",
          form({
            grant_type: "authorization_code",
            code: callback.searchParams.get("code")!,
            redirect_uri: callbackUrl,
            client_id: client.client_id,
            // Sent by a client that asked for one; there is none to check.
            client_secret: "unused",
            code_verifier: verifier,
          }),
        ),
      );
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as { access_token: string };
      const signedIn = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(signedIn).toMatchObject({ label: "Hosted bot", access: "approval-required" });
    }),
  ),
);

it.live("rejects a wrong PKCE verifier and spends the code", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const code = new URL(approved.redirectTo!).searchParams.get("code")!;
      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
            }),
          ),
        );
      const wrong = yield* exchange("b".repeat(64));
      expect(wrong.status).toBe(400);
      expect(yield* json<unknown>(wrong)).toMatchObject({ error: "invalid_grant" });
      expect((yield* exchange(verifier)).status).toBe(400);
    }),
  ),
);

it.live(
  "denies and refuses codes bound to another client's key or without the scopes it grants",
  () =>
    withRoutes((handler, auth) =>
      Effect.gen(function* () {
        const clientId = yield* registeredClientId(handler);
        const params = authorizeParams(clientId);

        const denied = yield* decide(handler, params, { _tag: "deny" });
        const deniedUrl = new URL(denied.redirectTo!);
        expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
        expect(deniedUrl.searchParams.get("state")).toBe("state-1");

        const approveWith = (code: string) =>
          decide(handler, params, { _tag: "pairing-code", access: "auto", code });

        // A Haven Connect code is bound to a device key: refused, and still usable by its device.
        const bound = yield* auth.createPairingLink({
          proofKeyThumbprint: "device-key-thumbprint",
        });
        expect((yield* approveWith(bound.credential)).status).toBe(400);
        const stillValid = yield* auth
          .exchangeBootstrapCredentialForAccessToken(
            bound.credential,
            undefined,
            { deviceType: "mobile" },
            { proofKeyThumbprint: "device-key-thumbprint" },
          )
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        expect(stillValid).toBe(true);

        const readOnly = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const readOnlyResponse = yield* approveWith(readOnly.credential);
        expect(readOnlyResponse.status).toBe(400);
        expect(readOnlyResponse.message).toContain("cannot grant this access");
        const operator = yield* auth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });
        const operatorFull = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "full-access",
          code: operator.credential,
        });
        expect(operatorFull.status).toBe(400);

        // A read-only code can approve read-only access.
        const readOnlyCode = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const readOnlyApproval = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "read-only",
          code: readOnlyCode.credential,
        });
        expect(readOnlyApproval.status).toBe(200);
        const readOnlyToken = yield* handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code: new URL(readOnlyApproval.redirectTo!).searchParams.get("code")!,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: verifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        ).pipe(Effect.flatMap(json<{ access_token: string; scope: string }>));
        expect(readOnlyToken.scope).toBe("orchestration:read");
        const readOnlyClient = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { headers: { authorization: `Bearer ${readOnlyToken.access_token}` } }),
          ),
        );
        expect(readOnlyClient.access).toBe("read-only");
      }),
    ),
);

it.live("one-click approves only access the browser session holds the scopes for", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const params = authorizeParams(clientId);
      // Signs a browser in through the real route and returns its session cookie.
      const browserCookie = (scopes: NonNullable<AuthCreatePairingCredentialInput["scopes"]>) =>
        Effect.gen(function* () {
          const pairing = yield* auth.issuePairingCredential({ scopes });
          const response = yield* handler(
            at("/api/auth/browser-session", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeJson({ credential: pairing.credential }),
            }),
          );
          return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        });
      const details = (cookie: string) =>
        handler(postJson("/oauth/mcp/approval", params, cookie)).pipe(
          Effect.flatMap(json<{ csrfToken?: string; oneClickAccess?: ReadonlyArray<string> }>),
        );

      const admin = yield* browserCookie([...AuthAdministrativeScopes]);
      const adminDetails = yield* details(admin);
      expect(adminDetails.csrfToken).toEqual(expect.any(String));
      expect(adminDetails.oneClickAccess).toEqual([
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      const oneClick = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: adminDetails.csrfToken! },
        admin,
      );
      expect(new URL(oneClick.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));

      // access:write alone cannot hand an agent thread control it does not hold.
      const accessOnly = yield* browserCookie(["access:read", "access:write"]);
      expect((yield* details(accessOnly)).csrfToken).toBeUndefined();
      const forged = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: "forged" },
        accessOnly,
      );
      expect(forged.status).toBe(400);
      expect(forged.message).toContain("Enter a pairing code instead");

      // A session that can read but not operate threads may approve read-only access only.
      const reader = yield* browserCookie(["access:write", "orchestration:read"]);
      const readerDetails = yield* details(reader);
      expect(readerDetails.csrfToken).toEqual(expect.any(String));
      // The page shows the pairing-code field for anything above read only.
      expect(readerDetails.oneClickAccess).toEqual(["read-only"]);
      const tooBroad = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(tooBroad.status).toBe(400);
      const readOnly = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "read-only", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(new URL(readOnly.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));
    }),
  ),
);

it.live("issues a revocable bearer token directly for an agent without OAuth", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const issued = yield* auth.issueMcpClientSession({
        label: "grok-bot",
        access: "auto",
        client: { deviceType: "bot" },
        ttl: Duration.days(365),
      });
      expect(issued.subject).toBe("mcp-client");
      const now = yield* Clock.currentTimeMillis;
      expect(issued.expiresAt.epochMilliseconds - now).toBeGreaterThan(
        Duration.toMillis(Duration.days(364)),
      );
      const asMcp = HttpServerRequest.fromWeb(
        at("/mcp", { headers: { authorization: `Bearer ${issued.token}` } }),
      );
      expect(yield* auth.authenticateMcpClient(asMcp)).toMatchObject({
        sessionId: issued.sessionId,
        label: "grok-bot",
        access: "auto",
      });

      // Like an OAuth-issued token, it is refused outside /mcp.
      const session = yield* handler(
        at("/api/auth/session", { headers: { authorization: `Bearer ${issued.token}` } }),
      );
      expect(yield* json<unknown>(session)).toMatchObject({ authenticated: false });

      expect(yield* auth.revokeSession(issued.sessionId)).toBe(true);
      expect((yield* Effect.exit(auth.authenticateMcpClient(asMcp)))._tag).toBe("Failure");
    }),
  ),
);

it("matches loopback redirects on everything but the port, and https redirects exactly", () => {
  const matches = McpOAuth.redirectMatches;
  expect(matches("http://localhost/callback", "http://localhost:9/callback")).toBe(true);
  expect(matches("http://127.0.0.1:1/callback", "http://127.0.0.1:2/callback")).toBe(true);
  expect(matches("http://localhost/callback", "http://127.0.0.1/callback")).toBe(false);
  expect(matches("http://localhost/callback", "https://localhost/callback")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb")).toBe(true);
  expect(matches("https://bot.example/cb", "https://bot.example:8443/cb")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb?x=1")).toBe(false);
  expect(matches("https://bot.example/cb", "https://evil.example/cb")).toBe(false);
});

it("validates Host and X-Forwarded-Host headers in requestUrls against origin spoofing", () => {
  // Valid https remote origin
  const validHttps = McpOAuth.requestUrls(
    HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1/.well-known/oauth-authorization-server", {
        headers: { host: "box.example.ts.net", "x-forwarded-proto": "https" },
      }),
    ),
  );
  expect(validHttps).toEqual({
    issuer: "https://box.example.ts.net",
    resource: "https://box.example.ts.net/mcp",
  });

  // Valid loopback HTTP origin
  const validLoopback = McpOAuth.requestUrls(
    HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1:3773/.well-known/oauth-authorization-server", {
        headers: { host: "127.0.0.1:3773" },
      }),
    ),
  );
  expect(validLoopback).toEqual({
    issuer: "http://127.0.0.1:3773",
    resource: "http://127.0.0.1:3773/mcp",
  });

  // Spoofed public Host (even with X-Forwarded-Proto: https), unconfigured wildcard *.ts.net,
  // multi-host injection, userinfo, and mismatched X-Forwarded-Host MUST fall back safely
  // to http://localhost.
  for (const spoofedHeaders of [
    { host: "evil.attacker.com" },
    { host: "evil.attacker.com", "x-forwarded-proto": "https" },
    { host: "attacker.ts.net", "x-forwarded-proto": "https" },
    { host: "evil.attacker.com, box.example.ts.net", "x-forwarded-proto": "https" },
    { host: "user@evil.attacker.com", "x-forwarded-proto": "https" },
    {
      host: "box.example.ts.net",
      "x-forwarded-host": "evil.attacker.com",
      "x-forwarded-proto": "https",
    },
  ]) {
    const resolved = McpOAuth.requestUrls(
      HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1/.well-known/oauth-authorization-server", {
          headers: spoofedHeaders,
        }),
      ),
    );
    expect(resolved).toEqual({
      issuer: "http://localhost",
      resource: "http://localhost/mcp",
    });
  }

  // Even explicit empty allowedOrigins must reject arbitrary *.ts.net hosts.
  expect(
    McpOAuth.requestUrls(
      HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1/.well-known/oauth-authorization-server", {
          headers: { host: "box.example.ts.net", "x-forwarded-proto": "https" },
        }),
      ),
      { allowedOrigins: [] },
    ),
  ).toEqual({
    issuer: "http://localhost",
    resource: "http://localhost/mcp",
  });

  // Explicitly configured HTTPS origin is permitted via allowedOrigins.
  const explicitAllowed = McpOAuth.requestUrls(
    HttpServerRequest.fromWeb(
      new Request("http://127.0.0.1/.well-known/oauth-authorization-server", {
        headers: { host: "relay.alstead.internal", "x-forwarded-proto": "https" },
      }),
    ),
    { allowedOrigins: ["https://relay.alstead.internal"] },
  );
  expect(explicitAllowed).toEqual({
    issuer: "https://relay.alstead.internal",
    resource: "https://relay.alstead.internal/mcp",
  });
});

it.effect("enforces per-caller sliding-window rate limits without cross-client DoS (MAJOR-8)", () =>
  Effect.gen(function* () {
    const oauth = yield* McpOAuth.McpOAuth;
    const attackerReq = HttpServerRequest.fromWeb(
      at("/oauth/mcp/register", { method: "POST", headers: { "x-real-ip": "203.0.113.10" } }),
    );
    const legitimateReq = HttpServerRequest.fromWeb(
      at("/oauth/mcp/register", { method: "POST", headers: { "x-real-ip": "198.51.100.20" } }),
    );

    // Attacker exhausts its own per-caller quota (2 registrations).
    yield* oauth.register({ client_name: "A", redirect_uris: [REDIRECT] }, attackerReq);
    yield* oauth.register({ client_name: "B", redirect_uris: [REDIRECT] }, attackerReq);
    const regLimited = yield* oauth
      .register({ client_name: "C", redirect_uris: [REDIRECT] }, attackerReq)
      .pipe(Effect.flip);
    expect(regLimited.error_description).toContain("Too many client registration requests");

    // Distinct legitimate caller is NOT DoS'd by attacker's exhausted bucket.
    const legitClient = yield* oauth.register(
      { client_name: "Legit", redirect_uris: [REDIRECT] },
      legitimateReq,
    );
    expect(legitClient.name).toBe("Legit");

    // Token exchange rate limit (2 attempts per caller IP — rotating client_id MUST NOT bypass it, MAJOR-2)
    const dummyReq = HttpServerRequest.fromWeb(
      at("/oauth/mcp/token", { method: "POST", headers: { "x-real-ip": "198.51.100.77" } }),
    );
    const dummyUrls = { issuer: ORIGIN, resource: `${ORIGIN}/mcp` };
    const first = yield* oauth
      .exchangeCode({
        request: dummyReq,
        urls: dummyUrls,
        token: {
          grant_type: "authorization_code" as const,
          code: "invalid-code",
          redirect_uri: REDIRECT,
          client_id: "fake.client.1",
          code_verifier: verifier,
        },
      })
      .pipe(Effect.flip);
    expect(first.error).toBe("invalid_client");
    const second = yield* oauth
      .exchangeCode({
        request: dummyReq,
        urls: dummyUrls,
        token: {
          grant_type: "authorization_code" as const,
          code: "invalid-code",
          redirect_uri: REDIRECT,
          client_id: "fake.client.2",
          code_verifier: verifier,
        },
      })
      .pipe(Effect.flip);
    expect(second.error).toBe("invalid_client");
    const third = yield* oauth
      .exchangeCode({
        request: dummyReq,
        urls: dummyUrls,
        token: {
          grant_type: "authorization_code" as const,
          code: "invalid-code",
          redirect_uri: REDIRECT,
          client_id: "fake.client.3",
          code_verifier: verifier,
        },
      })
      .pipe(Effect.flip);
    expect(third.error).toBe("invalid_grant");
    expect(third.error_description).toContain("Too many token exchange attempts");

    // Flooding >1,024 distinct caller IPs MUST NOT evict global registration/token limits (MAJOR-2).
    for (let i = 0; i < 1_050; i += 1) {
      const floodReq = HttpServerRequest.fromWeb(
        at("/oauth/mcp/token", {
          method: "POST",
          headers: { "x-real-ip": `203.0.113.${i % 250}-${i}` },
        }),
      );
      yield* oauth
        .exchangeCode({
          request: floodReq,
          urls: dummyUrls,
          token: {
            grant_type: "authorization_code" as const,
            code: "invalid-code",
            redirect_uri: REDIRECT,
            client_id: `flood.client.${i}`,
            code_verifier: verifier,
          },
        })
        .pipe(Effect.flip, Effect.asVoid);
    }
    // Global registration cap (configured to 3 below) was already consumed by 2 attacker + 1 legit = 3.
    // A brand-new IP must STILL be blocked by register:global (proving global buckets were NOT evicted).
    const afterFloodReg = yield* oauth
      .register(
        { client_name: "PostFlood", redirect_uris: [REDIRECT] },
        HttpServerRequest.fromWeb(
          at("/oauth/mcp/register", {
            method: "POST",
            headers: { "x-real-ip": "198.51.100.250" },
          }),
        ),
      )
      .pipe(Effect.flip);
    expect(afterFloodReg.error_description).toContain("Too many client registration requests");

    // Global token exchange cap (configured to 10 below) must ALSO still block a brand-new 1,051st IP.
    const afterFloodToken = yield* oauth
      .exchangeCode({
        request: HttpServerRequest.fromWeb(
          at("/oauth/mcp/token", {
            method: "POST",
            headers: { "x-real-ip": "198.51.100.251" },
          }),
        ),
        urls: dummyUrls,
        token: {
          grant_type: "authorization_code" as const,
          code: "invalid-code",
          redirect_uri: REDIRECT,
          client_id: "post-flood.client",
          code_verifier: verifier,
        },
      })
      .pipe(Effect.flip);
    expect(afterFloodToken.error).toBe("invalid_grant");
    expect(afterFloodToken.error_description).toContain("Too many token exchange attempts");
  }).pipe(
    Effect.provide(
      McpOAuth.layer.pipe(
        Layer.provide(
          Layer.succeed(McpOAuth.McpOAuthRateLimits, {
            windowMs: 60_000,
            maxRegistrationsPerWindow: 2,
            maxApprovalsPerWindow: 2,
            maxTokenExchangesPerWindow: 2,
            maxGlobalRegistrationsPerWindow: 3,
            maxGlobalTokenExchangesPerWindow: 10,
          }),
        ),
        Layer.provide(layerEnvironmentAuth),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.live(
  "merges ServerSettings.externalAgentPublicOrigin dynamically into OAuth discovery without restart",
  () =>
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const context = Context.make(Crypto.Crypto, crypto);
      let settingsService: ServerSettings.ServerSettingsService["Service"] | undefined;
      const layerSettings = ServerSettings.layerTest({});
      const layerWithSettings = Layer.mergeAll(
        Layer.effectDiscard(
          ServerSettings.ServerSettingsService.pipe(
            Effect.tap((service) => Effect.sync(() => (settingsService = service))),
          ),
        ),
        HttpApiBuilder.layer(AuthTestApi).pipe(
          Layer.provide(AuthHttp.layer),
          Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
        ),
      ).pipe(
        Layer.provideMerge(layerSettings),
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

      const customRequest = () =>
        new Request("http://127.0.0.1/.well-known/oauth-protected-resource/mcp", {
          headers: { host: "custom.workshop.example", "x-forwarded-proto": "https" },
        });

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layerWithSettings, { disableLogger: true })),
        (web) =>
          Effect.gen(function* () {
            const handle = (request: Request) =>
              Effect.promise(() => web.handler(request, context));

            // Before configuring externalAgentPublicOrigin, unconfigured host falls back to localhost.
            const before = yield* json<{ resource: string; authorization_servers: string[] }>(
              yield* handle(customRequest()),
            );
            expect(before.resource).toBe("http://localhost/mcp");

            // Env-configured origin still works alongside settings.
            const envOrigin = yield* json<{ resource: string }>(
              yield* handle(at("/.well-known/oauth-protected-resource/mcp")),
            );
            expect(envOrigin.resource).toBe(`${ORIGIN}/mcp`);

            // Updating ServerSettings enables the custom origin immediately with zero restart.
            yield* settingsService!.updateSettings({
              externalAgentPublicOrigin: "https://Custom.Workshop.Example/",
            });
            const afterEnable = yield* json<{
              resource: string;
              authorization_servers: string[];
            }>(yield* handle(customRequest()));
            expect(afterEnable).toMatchObject({
              resource: "https://custom.workshop.example/mcp",
              authorization_servers: ["https://custom.workshop.example"],
            });

            // Clearing the setting immediately stops trusting that origin.
            yield* settingsService!.updateSettings({ externalAgentPublicOrigin: null });
            const afterClear = yield* json<{ resource: string }>(yield* handle(customRequest()));
            expect(afterClear.resource).toBe("http://localhost/mcp");
          }),
        (web) => Effect.promise(() => web.dispose()),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("fails closed in resolveAllowedOAuthOrigins when ServerSettingsService fails", () =>
  Effect.gen(function* () {
    const origins = yield* resolveAllowedOAuthOrigins();
    expect(origins).toEqual([ORIGIN]);
  }).pipe(
    Effect.provide(
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.fail(
          new ServerSettingsError({
            settingsPath: "/tmp/corrupted-settings.json",
            operation: "read-file",
          }),
        ),
      }),
    ),
  ),
);
