// @effect-diagnostics nodeBuiltinImport:off - tests generate throwaway Ed25519 keys with node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CONNECT_ALLOWANCE_NONCE_PATTERN,
  CONNECT_ALLOWANCE_OWNER_ID_PATTERN,
  connectAllowanceSigningInput,
} from "@t3tools/contracts/alsteadContract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import * as AlsteadConnectAllowance from "./AlsteadConnectAllowance.ts";

const subtle = globalThis.crypto.subtle;

/** The contract's fixed vector (packages/workshop-contract/tests/contract.test.ts upstream). */
const RFC8032_TEST1_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const RFC8032_TEST1_PUBLIC_X = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
const VECTOR = {
  ownerId: "usr_0123456789abcdef",
  iat: 1794096000,
  nonce: "AAECAwQFBgcICQoLDA0ODw",
  body: '{"owner_id":"usr_0123456789abcdef","iat":1794096000,"nonce":"AAECAwQFBgcICQoLDA0ODw"}',
  bodySha256: "wuG24X9lyTBKdrGJGT0ij-GBEo09p3Os_9g4Kp18_YU",
  signingInput:
    "alstead-connect-allowance-v1\nPOST\n/api/connect/allowance\n1794096000\nAAECAwQFBgcICQoLDA0ODw\nwuG24X9lyTBKdrGJGT0ij-GBEo09p3Os_9g4Kp18_YU",
  signature:
    "1t-cuJQsUw8bO8j1tJXpYYTM-CV4-uEyb7fX39DKHsf-gaBujUgdxV1WNvTC3RU5hWEWppdVMzWo4hqJOAKsBQ",
} as const;

function throwawayKey() {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { kid: "relay-test", x: jwk.x as string, d: Redacted.make(jwk.d as string) };
}

function configWith(key: ReturnType<typeof throwawayKey>) {
  return RelayConfiguration.RelayConfiguration.of({
    relayIssuer: "https://relay.example.test",
    apns: null,
    apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
    cloudMintPrivateKey: Redacted.make("mint-private"),
    cloudMintPublicKey: "mint-public",
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
    alstead: {
      issuer: "https://alstead.example.test",
      current: { kid: "current", rawPublicKey: new Uint8Array(32) },
      relayServiceKey: key,
    },
  });
}

interface Seen {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly redirect: RequestRedirect | undefined;
}

type Reply = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

function harness(reply: Reply) {
  const key = throwawayKey();
  const seen: Seen[] = [];
  const http = HttpClient.make((request, url, _signal, fiber) =>
    Effect.gen(function* () {
      seen.push({
        url: url.toString(),
        headers: request.headers,
        body: request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
        redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
      });
      return HttpClientResponse.fromWeb(request, yield* reply(request));
    }),
  );
  const layer = AlsteadConnectAllowance.layer.pipe(
    Layer.provide(RelayConfiguration.layer(configWith(key))),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle })),
    Layer.provide(NodeCryptoLayer.layer),
  );
  return { key, seen, layer };
}

const answer = (body: unknown, status = 200) => Effect.succeed(Response.json(body, { status }));

/**
 * What Alstead checks before it answers (docs/ALSTEAD-CONNECT.md upstream): pinned kid, exactly
 * three body fields, canonical nonce, the hash of the bytes received, the signature, then iat.
 */
async function alsteadAccepts(
  seen: Seen,
  pinned: { readonly kid: string; readonly x: string },
  nowSeconds: number,
): Promise<boolean> {
  if (seen.headers["content-type"] !== "application/json") return false;
  if (seen.headers["alstead-relay-kid"] !== pinned.kid) return false;
  const signature = Base64Url.decode(seen.headers["alstead-relay-signature"] ?? "");
  if (Result.isFailure(signature) || signature.success.byteLength !== 64) return false;
  if (seen.body.byteLength > 1024) return false;
  const body = JSON.parse(new TextDecoder().decode(seen.body)) as Record<string, unknown>;
  if (Object.keys(body).sort().join(",") !== "iat,nonce,owner_id") return false;
  const { owner_id: ownerId, iat, nonce } = body;
  if (typeof ownerId !== "string" || !CONNECT_ALLOWANCE_OWNER_ID_PATTERN.test(ownerId))
    return false;
  if (typeof iat !== "number" || !Number.isSafeInteger(iat)) return false;
  if (typeof nonce !== "string" || !CONNECT_ALLOWANCE_NONCE_PATTERN.test(nonce)) return false;
  const nonceBytes = Base64Url.decode(nonce);
  if (Result.isFailure(nonceBytes) || Base64Url.encode(nonceBytes.success) !== nonce) return false;
  if (nonceBytes.success.byteLength < 16 || nonceBytes.success.byteLength > 32) return false;
  const bodySha256 = Base64Url.encode(
    new Uint8Array(await subtle.digest("SHA-256", new Uint8Array(seen.body))),
  );
  const signingInput = connectAllowanceSigningInput({
    method: "POST",
    path: "/api/connect/allowance",
    iat,
    nonce,
    bodySha256,
  });
  const publicKey = await subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: pinned.x },
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const verified = await subtle.verify(
    "Ed25519",
    publicKey,
    new Uint8Array(signature.success),
    new TextEncoder().encode(signingInput),
  );
  return verified && Math.abs(iat - nowSeconds) <= 60;
}

describe("Alstead allowance signing", () => {
  it("reproduces the contract's fixed vector byte for byte", async () => {
    const key = await AlsteadConnectAllowance.importRelayServiceKey(subtle, {
      x: RFC8032_TEST1_PUBLIC_X,
      d: Redacted.make(Base64Url.encode(Buffer.from(RFC8032_TEST1_SEED, "hex"))),
    });
    const signed = await AlsteadConnectAllowance.signAllowanceRequest({
      subtle,
      key,
      ownerId: VECTOR.ownerId,
      iat: VECTOR.iat,
      nonce: VECTOR.nonce,
    });
    expect(new TextDecoder().decode(signed.body)).toBe(VECTOR.body);
    expect(signed.bodySha256).toBe(VECTOR.bodySha256);
    expect(signed.signingInput).toBe(VECTOR.signingInput);
    expect(signed.signature).toBe(VECTOR.signature);
  });

  it("accepts only an exact 200 answer and caps max_age at 60 seconds", () => {
    expect(
      AlsteadConnectAllowance.parseAllowanceResponse(200, '{"allowance":1,"max_age":60}'),
    ).toEqual({ _tag: "Authoritative", allowance: 1, maxAgeSeconds: 60 });
    expect(
      AlsteadConnectAllowance.parseAllowanceResponse(200, '{"max_age":3600,"allowance":0}'),
    ).toEqual({ _tag: "Authoritative", allowance: 0, maxAgeSeconds: 60 });
    for (const text of [
      "",
      "null",
      "[]",
      '{"allowance":2,"max_age":60}',
      '{"allowance":"1","max_age":60}',
      '{"allowance":1}',
      '{"allowance":1,"max_age":-1}',
      '{"allowance":1,"max_age":1.5}',
      '{"allowance":1,"max_age":60,"plan":"personal"}',
    ]) {
      expect(AlsteadConnectAllowance.parseAllowanceResponse(200, text)._tag, text).toBe(
        "Unavailable",
      );
    }
    expect(
      AlsteadConnectAllowance.parseAllowanceResponse(401, '{"error":"stale_request"}'),
    ).toEqual({ _tag: "Unavailable", reason: "status", status: 401, error: "stale_request" });
  });
});

describe("Alstead allowance client", () => {
  it.effect("sends a fresh request Alstead would accept, without following redirects", () => {
    const { key, seen, layer } = harness(() => answer({ allowance: 1, max_age: 60 }));
    return Effect.gen(function* () {
      yield* TestClock.adjust("1794096000 seconds");
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_one")).toEqual({
        _tag: "Authoritative",
        allowance: 1,
        maxAgeSeconds: 60,
      });
      expect(yield* client.read("usr_two")).toMatchObject({ allowance: 1 });
      expect(seen).toHaveLength(2);
      const [first, second] = seen;
      expect(first?.url).toBe("https://alstead.example.test/api/connect/allowance");
      expect(first?.redirect).toBe("error");
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      for (const request of seen) {
        expect(yield* Effect.promise(() => alsteadAccepts(request, key, now))).toBe(true);
      }
      const nonceOf = (request: Seen | undefined) =>
        JSON.parse(new TextDecoder().decode(request?.body)).nonce;
      expect(nonceOf(first)).not.toBe(nonceOf(second));
      // Another key's public half must not verify the same request.
      expect(yield* Effect.promise(() => alsteadAccepts(first!, throwawayKey(), now))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reuses an answer until max_age passes, per owner", () => {
    let allowance = 1;
    const { seen, layer } = harness(() => answer({ allowance, max_age: 60 }));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 1 });
      allowance = 0;
      yield* TestClock.adjust("59 seconds");
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 1 });
      expect(seen).toHaveLength(1);
      expect(yield* client.read("usr_b")).toMatchObject({ allowance: 0 });
      expect(seen).toHaveLength(2);
      yield* TestClock.adjust("1 second");
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 0 });
      expect(seen).toHaveLength(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks Alstead live when told to bypass the cache, and keeps the live answer", () => {
    let allowance = 1;
    const { seen, layer } = harness(() => answer({ allowance, max_age: 60 }));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 1 });
      allowance = 0;
      // A cached 1 is still fresh, but a teardown caller must see what Alstead says now.
      expect(yield* client.read("usr_a", { bypassCache: true })).toMatchObject({
        _tag: "Authoritative",
        allowance: 0,
      });
      expect(seen).toHaveLength(2);
      // The live answer refreshed the cache.
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 0 });
      expect(seen).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reuses a 0 for only ten seconds, so an upgrade is seen quickly", () => {
    let allowance = 0;
    const { seen, layer } = harness(() => answer({ allowance, max_age: 60 }));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 0 });
      allowance = 1;
      yield* TestClock.adjust("9 seconds");
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 0, maxAgeSeconds: 1 });
      expect(seen).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 1 });
      expect(seen).toHaveLength(2);
      // A 1 still keeps the full max_age.
      allowance = 0;
      yield* TestClock.adjust("59 seconds");
      expect(yield* client.read("usr_a")).toMatchObject({ allowance: 1 });
      expect(seen).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not cache a max_age of 0", () => {
    const { seen, layer } = harness(() => answer({ allowance: 1, max_age: 0 }));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      yield* client.read("usr_a");
      yield* client.read("usr_a");
      expect(seen).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("never caches a failure and asks again on the next call", () => {
    let healthy = false;
    const { seen, layer } = harness(() =>
      healthy
        ? answer({ allowance: 1, max_age: 60 })
        : answer({ error: "connect_unavailable" }, 503),
    );
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_a")).toEqual({
        _tag: "Unavailable",
        reason: "status",
        status: 503,
        error: "connect_unavailable",
      });
      healthy = true;
      expect(yield* client.read("usr_a")).toMatchObject({ _tag: "Authoritative", allowance: 1 });
      expect(seen).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports malformed, oversized and transport failures as unavailable", () => {
    let reply: Reply = () => answer({ allowance: 1, max_age: 60, extra: true });
    const { layer } = harness((request) => reply(request));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("usr_a")).toMatchObject({ reason: "malformed" });
      reply = () => Effect.succeed(new Response(`{"allowance":1,"max_age":60}${" ".repeat(2048)}`));
      expect(yield* client.read("usr_a")).toMatchObject({ reason: "malformed", status: 200 });
      reply = () => Effect.succeed(Response.redirect("https://elsewhere.example.test/", 302));
      expect(yield* client.read("usr_a")).toMatchObject({ reason: "status", status: 302 });
      reply = (request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: new Error("offline") }),
          }),
        );
      expect(yield* client.read("usr_a")).toMatchObject({ reason: "transport" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives up after three seconds", () => {
    const sent = Deferred.makeUnsafe<void>();
    const { layer } = harness(() =>
      Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
    );
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      const fiber = yield* Effect.forkChild(client.read("usr_a"));
      yield* Deferred.await(sent);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({ _tag: "Unavailable", reason: "timeout" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends nothing for an owner id Alstead would refuse", () => {
    const { seen, layer } = harness(() => answer({ allowance: 1, max_age: 60 }));
    return Effect.gen(function* () {
      const client = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
      expect(yield* client.read("user@example.test")).toEqual({
        _tag: "Unavailable",
        reason: "invalid_owner",
      });
      expect(seen).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
});
