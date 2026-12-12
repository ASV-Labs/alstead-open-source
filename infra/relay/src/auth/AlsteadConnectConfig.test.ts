import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

// @effect-diagnostics nodeBuiltinImport:off - tests generate throwaway Ed25519 keys with node:crypto.
import * as NodeCrypto from "node:crypto";
import * as Redacted from "effect/Redacted";

import {
  loadRelayAuthSettings,
  relayServiceKeyFrom,
  resolveAlsteadConnectSettings,
} from "./AlsteadConnectConfig.ts";

const currentKey = Buffer.alloc(32, 7).toString("base64url");

function throwawayJwk(): Record<string, string> {
  const { privateKey } = NodeCrypto.generateKeyPairSync("ed25519");
  return privateKey.export({ format: "jwk" }) as Record<string, string>;
}

const relayJwk = throwawayJwk();
const relayService = { relayServiceKid: "relay-1", relayServiceKey: JSON.stringify(relayJwk) };

describe("Alstead Connect configuration", () => {
  it("keeps Clerk when no Alstead setting is present", () => {
    expect(resolveAlsteadConnectSettings({})).toEqual({ _tag: "legacy" });
  });

  it("rejects a partial Alstead setting instead of falling back", () => {
    const resolved = resolveAlsteadConnectSettings({ url: "https://auth.example.test" });
    expect(resolved._tag).toBe("invalid");
  });

  it("rejects an invalid current key", () => {
    const resolved = resolveAlsteadConnectSettings({
      url: "https://auth.example.test",
      currentKid: "current",
      currentKey: "not-a-key",
    });
    expect(resolved._tag).toBe("invalid");
  });

  it("fails closed for explicitly empty settings", () => {
    expect(resolveAlsteadConnectSettings({ url: "" })._tag).toBe("invalid");
  });

  it("rejects unsafe or non-origin issuers and ambiguous rotation keys", () => {
    for (const url of [
      "http://auth.example.test",
      "https://user:pass@auth.example.test",
      "https://auth.example.test/path",
      "https://auth.example.test/?query=1",
    ]) {
      expect(
        resolveAlsteadConnectSettings({ url, currentKid: "current", currentKey, ...relayService })
          ._tag,
      ).toBe("invalid");
    }
    expect(
      resolveAlsteadConnectSettings({
        url: "https://auth.example.test",
        currentKid: "current",
        currentKey,
        previousKid: "current",
        previousKey: currentKey,
        ...relayService,
      })._tag,
    ).toBe("invalid");
    expect(
      resolveAlsteadConnectSettings({
        url: "http://127.0.0.1:3150",
        currentKid: "current",
        currentKey,
        ...relayService,
      })._tag,
    ).toBe("alstead");
  });

  it.effect("does not require Clerk when Alstead settings are complete", () =>
    Effect.gen(function* () {
      const settings = yield* loadRelayAuthSettings.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                ALSTEAD_AUTH_PUBLIC_URL: "https://auth.example.test/",
                ALSTEAD_CONNECT_KEY_CURRENT_KID: "current",
                ALSTEAD_CONNECT_KEY_CURRENT: currentKey,
                ALSTEAD_CONNECT_RELAY_SERVICE_KID: "relay-1",
                ALSTEAD_CONNECT_RELAY_SERVICE_KEY: JSON.stringify(relayJwk),
              },
            }),
          ),
        ),
      );
      expect(settings).toMatchObject({
        alstead: {
          issuer: "https://auth.example.test",
          relayServiceKey: { kid: "relay-1", x: relayJwk.x },
        },
      });
      expect("clerkSecretKey" in settings).toBe(false);
    }),
  );

  it.effect("fails Alstead mode without the relay service key", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        loadRelayAuthSettings.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  ALSTEAD_AUTH_PUBLIC_URL: "https://auth.example.test",
                  ALSTEAD_CONNECT_KEY_CURRENT_KID: "current",
                  ALSTEAD_CONNECT_KEY_CURRENT: currentKey,
                },
              }),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("ConfigError");
      expect(error.message).toContain("ALSTEAD_CONNECT_RELAY_SERVICE_KEY");
    }),
  );

  it("refuses a relay key whose public half is Alstead's current or previous Connect key", () => {
    const relayX = relayJwk.x!;
    const reused = Buffer.from(relayX, "base64url");
    expect(relayServiceKeyFrom("relay-1", JSON.stringify(relayJwk), [reused])).toBeNull();
    expect(relayServiceKeyFrom("relay-1", JSON.stringify(relayJwk), [Buffer.alloc(32, 7)])?.x).toBe(
      relayJwk.x,
    );
    const base = {
      url: "https://auth.example.test",
      currentKid: "current",
      currentKey,
      ...relayService,
    };
    for (const settings of [
      { ...base, currentKey: relayX },
      { ...base, previousKid: "previous", previousKey: relayX },
    ]) {
      const resolved = resolveAlsteadConnectSettings(settings);
      expect(resolved._tag).toBe("invalid");
      expect(resolved._tag === "invalid" && resolved.message).toContain("same public key");
      expect(JSON.stringify(resolved)).not.toContain(relayJwk.d);
    }
    expect(resolveAlsteadConnectSettings(base)._tag).toBe("alstead");
  });

  it("accepts only a private Ed25519 JWK whose d derives its x, and never echoes it", () => {
    const key = relayServiceKeyFrom("relay-1", JSON.stringify(relayJwk));
    expect(key?.x).toBe(relayJwk.x);
    expect(key && Redacted.value(key.d)).toBe(relayJwk.d);
    const other = throwawayJwk();
    const rejected = [
      ["relay 1", relayJwk],
      ["", relayJwk],
      ["relay-1", { ...relayJwk, x: other.x }],
      ["relay-1", { ...relayJwk, kid: "relay-1" }],
      ["relay-1", { kty: relayJwk.kty, crv: relayJwk.crv, x: relayJwk.x }],
      ["relay-1", { ...relayJwk, crv: "X25519" }],
      ["relay-1", { ...relayJwk, d: `${relayJwk.d}=` }],
      // RFC 8032 section 7.1 TEST 1: public, so never a real relay key.
      [
        "relay-1",
        {
          kty: "OKP",
          crv: "Ed25519",
          x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
          d: Buffer.from(
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            "hex",
          ).toString("base64url"),
        },
      ],
    ] as const;
    for (const [kid, jwk] of rejected) {
      expect(relayServiceKeyFrom(kid, JSON.stringify(jwk)), JSON.stringify({ kid })).toBeNull();
    }
    expect(relayServiceKeyFrom("relay-1", "not json")).toBeNull();
    const resolved = resolveAlsteadConnectSettings({
      url: "https://auth.example.test",
      currentKid: "current",
      currentKey,
      relayServiceKid: "relay-1",
      relayServiceKey: JSON.stringify({ ...relayJwk, x: other.x }),
    });
    expect(resolved._tag).toBe("invalid");
    expect(JSON.stringify(resolved)).not.toContain(relayJwk.d);
  });

  it.effect("fails a partial Alstead install before asking for Clerk", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        loadRelayAuthSettings.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { ALSTEAD_AUTH_PUBLIC_URL: "https://auth.example.test" },
              }),
            ),
          ),
        ),
      );
      expect(error._tag).toBe("ConfigError");
      expect(error.message).toContain("incomplete");
      expect(error.message).not.toContain("CLERK_SECRET_KEY");
    }),
  );
});
