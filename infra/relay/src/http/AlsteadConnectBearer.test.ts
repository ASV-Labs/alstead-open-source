// @effect-diagnostics-next-line nodeBuiltinImport:off -- Ed25519 route tokens need node:crypto.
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
import { EnvironmentId } from "@t3tools/contracts";
import { RelayApi } from "@t3tools/contracts/relay";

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

function tokenFor(input: {
  readonly privateKey: ReturnType<typeof NodeCrypto.generateKeyPairSync>["privateKey"];
  readonly lifetimeSeconds: number;
  readonly now: number;
}): string {
  const header = { alg: "EdDSA", typ: "JWT", kid: "current" };
  const payload = {
    iss: "https://auth.example.test",
    aud: "alstead-connect-relay",
    sub: "owner-mobile",
    wid: "workspace-1",
    sid: "session-1",
    scope: "connect:manage",
    jti: `jti-${input.lifetimeSeconds}`,
    iat: input.now,
    exp: input.now + input.lifetimeSeconds,
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = NodeCrypto.sign(
    null,
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    input.privateKey,
  );
  return `${encodedHeader}.${encodedPayload}.${signature.toString("base64url")}`;
}

const pair = NodeCrypto.generateKeyPairSync("ed25519");
const rawPublicKey = new Uint8Array(
  Buffer.from((pair.publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url"),
);

const settings = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  cloudMintPrivateKey: Redacted.make("mint-private"),
  cloudMintPublicKey: "mint-public",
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
  environmentId: EnvironmentId.make("env-mobile"),
  label: "Mobile computer",
  endpoint: {
    httpBaseUrl: "https://env.example.test",
    wsBaseUrl: "wss://env.example.test",
    providerKind: "cloudflare_tunnel" as const,
  },
  linkedAt: "2026-10-19T00:00:00.000Z",
};

describe("Alstead shared bearer routes", () => {
  it.live("accepts a 900-second mobile token on list and link", () => {
    const seen: string[] = [];
    const services = Layer.mergeAll(
      Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
      NodeCryptoLayer.layer,
      Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
      Layer.mock(Devices.Devices, {}),
      Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
      Layer.mock(HookInbox.HookInbox, {}),
      Layer.mock(RelayDb.RelayTransactions, {}),
      Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
      Layer.mock(EnvironmentLinks.EnvironmentLinks, {
        listForUser: ({ userId }: { userId: string }) => {
          seen.push(userId);
          return Effect.succeed([environment]);
        },
      }),
      Layer.mock(EnvironmentLinker.EnvironmentLinker, {
        link: ({ userId }: { userId: string }) => {
          seen.push(userId);
          return Effect.succeed({
            environmentId: environment.environmentId,
            endpoint: environment.endpoint,
            endpointRuntime: null,
            environmentCredential: "credential",
          });
        },
      }),
    );
    const handlers = RelayHttpApi.layerClientApi.pipe(
      Layer.provideMerge(RelayHttpApi.layerClientAuth),
      Layer.provideMerge(services),
    );
    return Effect.gen(function* () {
      const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
      const mobileToken = tokenFor({ privateKey: pair.privateKey, lifetimeSeconds: 900, now });
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provideMerge(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (webApp) => Effect.promise(() => webApp.dispose()),
      );
      const list = yield* Effect.promise(() => {
        const context = Context.empty();
        return app.handler(
          new Request("https://relay.example.test/v1/environments", {
            headers: { authorization: `Bearer ${mobileToken}` },
          }),
          context,
        );
      });
      expect(list.status).toBe(200);
      expect(yield* Effect.promise(() => list.json())).toEqual({ environments: [environment] });
      const link = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/environment-links", {
            method: "POST",
            headers: {
              authorization: `Bearer ${mobileToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              proof: "proof",
              notificationsEnabled: false,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            }),
          }),
          Context.empty(),
        ),
      );
      expect(link.status).toBe(200);
      const linked = yield* Effect.promise(() => link.json());
      expect(linked).toMatchObject({ ok: true, cloudUserId: "owner-mobile" });
      expect(seen).toEqual(["owner-mobile", "owner-mobile"]);
    }).pipe(Effect.scoped);
  });

  it.live("rejects a 901-second token on the list route", () => {
    const services = Layer.mergeAll(
      Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
      NodeCryptoLayer.layer,
      Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
      Layer.mock(Devices.Devices, {}),
      Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
      Layer.mock(HookInbox.HookInbox, {}),
      Layer.mock(RelayDb.RelayTransactions, {}),
      Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
      Layer.mock(EnvironmentLinks.EnvironmentLinks, {
        listForUser: () => Effect.succeed([]),
      }),
      Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
    );
    const handlers = RelayHttpApi.layerClientApi.pipe(
      Layer.provideMerge(RelayHttpApi.layerClientAuth),
      Layer.provideMerge(services),
    );
    return Effect.gen(function* () {
      const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
      const expiredLifetimeToken = tokenFor({
        privateKey: pair.privateKey,
        lifetimeSeconds: 901,
        now,
      });
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provideMerge(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (webApp) => Effect.promise(() => webApp.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/environments", {
            headers: { authorization: `Bearer ${expiredLifetimeToken}` },
          }),
          Context.empty(),
        ),
      );
      expect(response.status).toBe(401);
    }).pipe(Effect.scoped);
  });
});
