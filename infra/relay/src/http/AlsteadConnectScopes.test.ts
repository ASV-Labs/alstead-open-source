// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no Ed25519 key generation.
import * as NodeCrypto from "node:crypto";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlError from "effect/sql/SqlError";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayApi } from "@t3tools/contracts/relay";

import * as AlsteadConnectAdmission from "../auth/AlsteadConnectAdmission.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as EnvironmentConnector from "../environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as RelayDb from "../db.ts";
import * as Devices from "../agentActivity/Devices.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayHttpApi from "./Api.ts";

const alsteadPair = NodeCrypto.generateKeyPairSync("ed25519");
const mintPair = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const rawPublicKey = new Uint8Array(
  Buffer.from((alsteadPair.publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url"),
);

function alsteadToken(input: {
  readonly now: number;
  readonly scope: string;
  readonly lifetimeSeconds?: number;
  readonly eid?: string;
}): string {
  const header = { alg: "EdDSA", typ: "JWT", kid: "current" };
  const payload = {
    iss: "https://auth.example.test",
    aud: "alstead-connect-relay",
    sub: "owner-1",
    wid: "workspace-1",
    sid: "session-1",
    scope: input.scope,
    ...(input.eid === undefined ? {} : { eid: input.eid }),
    jti: `jti-${input.scope}-${input.eid ?? "none"}`,
    iat: input.now,
    exp: input.now + (input.lifetimeSeconds ?? 300),
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = NodeCrypto.sign(
    null,
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    alsteadPair.privateKey,
  );
  return `${encodedHeader}.${encodedPayload}.${signature.toString("base64url")}`;
}

const settings = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  cloudMintPrivateKey: Redacted.make(mintPair.privateKey),
  cloudMintPublicKey: mintPair.publicKey,
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  alstead: {
    issuer: "https://auth.example.test",
    current: { kid: "current", rawPublicKey },
    // Never used to sign here: these routes do not ask for an allowance.
    relayServiceKey: { kid: "relay", x: "unused", d: Redacted.make("unused") },
  },
});

const environment = {
  environmentId: EnvironmentId.make("env-one"),
  label: "Studio Mac",
  endpoint: {
    httpBaseUrl: "https://one.example.test",
    wsBaseUrl: "wss://one.example.test",
    providerKind: "cloudflare_tunnel" as const,
  },
  linkedAt: "2026-10-19T00:00:00.000Z",
};

/** Real client, token and DPoP-client handlers; boundary services are recorded fakes. */
const relayApp = relayAppWith();

/** How admission fails: a denial with this reason, or the admission transaction's own SqlError. */
type AdmissionFailure = AlsteadConnectAdmission.AlsteadConnectDenied["reason"] | "sql_error";

function relayAppWith(denied?: AdmissionFailure) {
  return Effect.gen(function* () {
    const reached: string[] = [];
    const configLayer = Layer.succeed(RelayConfiguration.RelayConfiguration, settings);
    const notLinked = (environmentId: string, operation: "connect" | "status") =>
      Effect.fail(
        new EnvironmentConnector.EnvironmentConnectNotAuthorized({
          environmentId,
          operation,
          reason: "environment_link_not_found",
        }),
      );
    const services = Layer.mergeAll(
      configLayer,
      NodeCryptoLayer.layer,
      RelayTokens.layer.pipe(Layer.provide(configLayer)),
      Layer.mock(DpopProofs.DpopProofReplay, {
        verifyAndConsume: () => Effect.succeed("thumb-1"),
      }),
      Layer.mock(EnvironmentConnector.EnvironmentConnector, {
        connect: ({ environmentId }: { environmentId: string }) => {
          reached.push(`connect:${environmentId}`);
          return notLinked(environmentId, "connect");
        },
        status: ({ environmentId }: { environmentId: string }) => {
          reached.push(`status:${environmentId}`);
          return notLinked(environmentId, "status");
        },
      }),
      Layer.mock(Devices.Devices, {
        listForUser: () => {
          reached.push("devices");
          return Effect.succeed([]);
        },
      }),
      Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
      Layer.mock(HookInbox.HookInbox, {}),
      Layer.mock(RelayDb.RelayTransactions, {}),
      Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {
        release: () => {
          reached.push("release");
          return Effect.succeed(true);
        },
      }),
      Layer.mock(EnvironmentLinks.EnvironmentLinks, {
        listForUser: () => {
          reached.push("list");
          return Effect.succeed([environment]);
        },
      }),
      Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
      ...(denied === undefined
        ? []
        : [
            Layer.mock(AlsteadConnectAdmission.AlsteadConnectAdmission, {
              withLinkAdmission: (ownerId: string) =>
                denied === "sql_error"
                  ? Effect.fail(
                      new SqlError.SqlError({
                        reason: new SqlError.ConnectionError({
                          cause: new Error("connection reset"),
                        }),
                      }),
                    )
                  : Effect.fail(
                      new AlsteadConnectAdmission.AlsteadConnectDenied({ ownerId, reason: denied }),
                    ),
            }),
          ]),
    );
    const handlers = Layer.mergeAll(
      RelayHttpApi.layerClientApi.pipe(Layer.provideMerge(RelayHttpApi.layerClientAuth)),
      RelayHttpApi.layerTokenApi,
      RelayHttpApi.layerDpopClientApi.pipe(Layer.provideMerge(RelayHttpApi.layerDpopClientAuth)),
    ).pipe(Layer.provideMerge(services));
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(
            HttpApi.make("RelayApi").add(
              RelayApi.groups.client,
              RelayApi.groups.token,
              RelayApi.groups.dpopClient,
            ),
          ).pipe(Layer.provideMerge(handlers), Layer.provide(HttpServer.layerServices)),
          { disableLogger: true },
        ),
      ),
      (webApp) => Effect.promise(() => webApp.dispose()),
    );
    const send = (request: Request) => Effect.promise(() => app.handler(request, Context.empty()));
    const exchange = (subjectToken: string, scope: string, clientId = "t3-web") =>
      send(
        new Request("https://relay.example.test/v1/client/dpop-token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", dpop: "proof" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: subjectToken,
            subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            resource: "https://relay.example.test",
            scope,
            client_id: clientId,
          }).toString(),
        }),
      );
    const connect = (accessToken: string, environmentId: string) =>
      send(
        new Request(`https://relay.example.test/v1/environments/${environmentId}/connect`, {
          method: "POST",
          headers: {
            authorization: `DPoP ${accessToken}`,
            dpop: "proof",
            "content-type": "application/json",
          },
          body: JSON.stringify({ clientProofKeyThumbprint: "thumb-1" }),
        }),
      );
    const status = (accessToken: string, environmentId: string) =>
      send(
        new Request(`https://relay.example.test/v1/environments/${environmentId}/status`, {
          method: "POST",
          headers: { authorization: `DPoP ${accessToken}`, dpop: "proof" },
        }),
      );
    const bearer = (token: string, path: string, method = "GET") =>
      send(
        new Request(`https://relay.example.test${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        }),
      );
    const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
    return { reached, exchange, connect, status, bearer, now };
  });
}

const accessTokenFrom = (response: Response) =>
  Effect.promise(async () => ((await response.json()) as { access_token: string }).access_token);

describe("Alstead Connect scopes at the relay", () => {
  it.live("list, devices, unlink and tunnel release require connect:manage", () =>
    Effect.gen(function* () {
      const relay = yield* relayApp;
      const manage = alsteadToken({
        now: relay.now,
        scope: "connect:manage",
        lifetimeSeconds: 900,
      });
      expect((yield* relay.bearer(manage, "/v1/environments")).status).toBe(200);
      const routes: ReadonlyArray<readonly [string, string]> = [
        ["/v1/environments", "GET"],
        ["/v2/client/devices", "GET"],
        ["/v1/client/environment-links/env-one", "DELETE"],
        ["/v1/client/environment-links/env-one/tunnel", "DELETE"],
      ];
      const refused = [
        alsteadToken({ now: relay.now, scope: "connect:frame", eid: "env-one" }),
        // The single scope every token carried before the split.
        alsteadToken({ now: relay.now, scope: "connect" }),
      ];
      for (const token of refused)
        for (const [path, method] of routes)
          expect((yield* relay.bearer(token, path, method)).status, `${method} ${path}`).toBe(401);
      expect(relay.reached).toEqual(["list"]);
    }).pipe(Effect.scoped),
  );

  it.live("a frame token reaches only the environment it was minted for", () =>
    Effect.gen(function* () {
      const relay = yield* relayApp;
      const frame = alsteadToken({ now: relay.now, scope: "connect:frame", eid: "env-one" });
      const exchanged = yield* relay.exchange(frame, "environment:connect environment:status");
      expect(exchanged.status).toBe(200);
      const access = yield* accessTokenFrom(exchanged);
      expect((yield* relay.connect(access, "env-two")).status).toBe(401);
      expect((yield* relay.status(access, "env-two")).status).toBe(401);
      expect(relay.reached).toEqual([]);
      yield* relay.connect(access, "env-one");
      yield* relay.status(access, "env-one");
      expect(relay.reached).toEqual(["connect:env-one", "status:env-one"]);
    }).pipe(Effect.scoped),
  );

  it.live("a frame token cannot obtain mobile registration or outlive five minutes", () =>
    Effect.gen(function* () {
      const relay = yield* relayApp;
      const frame = alsteadToken({ now: relay.now, scope: "connect:frame", eid: "env-one" });
      expect(
        (yield* relay.exchange(frame, "environment:connect mobile:registration", "t3-mobile"))
          .status,
      ).toBe(401);
      const long = alsteadToken({
        now: relay.now,
        scope: "connect:frame",
        eid: "env-one",
        lifetimeSeconds: 900,
      });
      expect((yield* relay.exchange(long, "environment:connect")).status).toBe(401);
      const unbound = alsteadToken({ now: relay.now, scope: "connect:frame" });
      expect((yield* relay.exchange(unbound, "environment:connect")).status).toBe(401);
    }).pipe(Effect.scoped),
  );

  it.live("a native connect:manage token opens any of the owner's environments", () =>
    Effect.gen(function* () {
      const relay = yield* relayApp;
      const manage = alsteadToken({
        now: relay.now,
        scope: "connect:manage",
        lifetimeSeconds: 900,
      });
      const exchanged = yield* relay.exchange(
        manage,
        "environment:connect environment:status mobile:registration",
        "t3-mobile",
      );
      expect(exchanged.status).toBe(200);
      const access = yield* accessTokenFrom(exchanged);
      yield* relay.connect(access, "env-one");
      yield* relay.connect(access, "env-two");
      expect(relay.reached).toEqual(["connect:env-one", "connect:env-two"]);
    }).pipe(Effect.scoped),
  );
});

describe("Alstead allowance at connect", () => {
  const connectWith = (denied: AdmissionFailure) =>
    Effect.gen(function* () {
      const relay = yield* relayAppWith(denied);
      const manage = alsteadToken({
        now: relay.now,
        scope: "connect:manage",
        lifetimeSeconds: 900,
      });
      const access = yield* accessTokenFrom(yield* relay.exchange(manage, "environment:connect"));
      const response = yield* relay.connect(access, "env-one");
      const body = yield* Effect.promise(() => response.json() as Promise<Record<string, unknown>>);
      return { status: response.status, body };
    });

  it.live("answers a missing Alstead answer with a retryable 503, not a refusal", () =>
    Effect.gen(function* () {
      const { status, body } = yield* connectWith("allowance_unavailable");
      expect(status).toBe(503);
      expect(body).toMatchObject({
        _tag: "RelayEnvironmentLinkUnavailableError",
        code: "environment_link_unavailable",
        reason: "alstead_allowance_unavailable",
      });
    }).pipe(Effect.scoped),
  );

  it.live.each(["query_failed", "sql_error"] as const)(
    "answers a relay database failure (%s) with the same retryable 503, not a refusal",
    (failure) =>
      Effect.gen(function* () {
        const { status, body } = yield* connectWith(failure);
        expect(status).toBe(503);
        expect(body).toMatchObject({
          _tag: "RelayEnvironmentLinkUnavailableError",
          code: "environment_link_unavailable",
          reason: "alstead_allowance_unavailable",
        });
      }).pipe(Effect.scoped),
  );

  it.live("still refuses an allowance of 0", () =>
    Effect.gen(function* () {
      const { status, body } = yield* connectWith("allowance");
      expect(status).toBe(401);
      expect(body).toMatchObject({ _tag: "RelayAuthInvalidError", reason: "not_authorized" });
    }).pipe(Effect.scoped),
  );
});
