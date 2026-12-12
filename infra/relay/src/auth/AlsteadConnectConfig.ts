import { ed25519 } from "@noble/curves/ed25519";
import { CONNECT_RELAY_KID_PATTERN } from "@t3tools/contracts/alsteadContract";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import {
  normalizeAuthPublicUrl,
  publicKeyFromBase64Url,
  type AlsteadConnectVerifierConfig,
} from "./AlsteadConnectJwt.ts";

export interface AlsteadConnectRawSettings {
  readonly url?: string;
  readonly currentKid?: string;
  readonly currentKey?: string;
  readonly previousKid?: string;
  readonly previousKey?: string;
  /** Kid Alstead pins for the relay's allowance-call signing key. */
  readonly relayServiceKid?: string;
  /** The relay's Ed25519 private JWK, `{"kty":"OKP","crv":"Ed25519","x":…,"d":…}`. */
  readonly relayServiceKey?: string;
}

/** The key the relay signs `POST /api/connect/allowance` with. Alstead pins `kid` and `x`. */
export interface AlsteadRelayServiceKey {
  readonly kid: string;
  readonly x: string;
  readonly d: Redacted.Redacted<string>;
}

export interface AlsteadConnectRelayConfig extends AlsteadConnectVerifierConfig {
  readonly relayServiceKey: AlsteadRelayServiceKey;
}

export type AlsteadConnectResolution =
  | { readonly _tag: "legacy" }
  | { readonly _tag: "alstead"; readonly alstead: AlsteadConnectRelayConfig }
  | { readonly _tag: "invalid"; readonly message: string };

/** RFC 8032 section 7.1 TEST 1. Public, so Alstead refuses it and so does the relay. */
const RFC8032_TEST1_PUBLIC_X = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";

function canonical32(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value)) return null;
  const decoded = Base64Url.decode(value);
  if (Result.isFailure(decoded) || decoded.success.byteLength !== 32) return null;
  return Base64Url.encode(decoded.success) === value ? decoded.success : null;
}

/**
 * Accepts exactly an Ed25519 private JWK whose `d` derives its `x`. Never echoes the input.
 * `issuerKeys` are Alstead's Connect token keys (current and previous): a relay key with the same
 * public `x` is refused, because one key must never both sign tokens and sign allowance calls.
 */
export function relayServiceKeyFrom(
  kid: string,
  jwk: string,
  issuerKeys: ReadonlyArray<Uint8Array> = [],
): AlsteadRelayServiceKey | null {
  const trimmedKid = kid.trim();
  if (!CONNECT_RELAY_KID_PATTERN.test(trimmedKid)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jwk);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "crv,d,kty,x") return null;
  if (record.kty !== "OKP" || record.crv !== "Ed25519") return null;
  const x = canonical32(record.x);
  const d = canonical32(record.d);
  if (!x || !d || record.x === RFC8032_TEST1_PUBLIC_X) return null;
  let derived: Uint8Array;
  try {
    derived = ed25519.getPublicKey(d);
  } catch {
    return null;
  }
  if (Base64Url.encode(derived) !== record.x) return null;
  if (issuerKeys.some((key) => sameBytes(key, x))) return null;
  return { kid: trimmedKid, x: record.x as string, d: Redacted.make(record.d as string) };
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

const present = (value: string | undefined): value is string =>
  value !== undefined && value.trim().length > 0;

function issuerFrom(value: string): string | null {
  const issuer = normalizeAuthPublicUrl(value);
  if (!issuer) return null;
  try {
    const url = new URL(issuer);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    if (!url.host || url.username || url.password || url.origin !== issuer) return null;
    return issuer;
  } catch {
    return null;
  }
}

/** Absent settings stay on Clerk. Any present Alstead setting must be complete and valid. */
export function resolveAlsteadConnectSettings(
  raw: AlsteadConnectRawSettings,
): AlsteadConnectResolution {
  const anySet = [
    raw.url,
    raw.currentKid,
    raw.currentKey,
    raw.previousKid,
    raw.previousKey,
    raw.relayServiceKid,
    raw.relayServiceKey,
  ].some((value) => value !== undefined);
  if (!anySet) return { _tag: "legacy" };
  if (
    !present(raw.url) ||
    !present(raw.currentKid) ||
    !present(raw.currentKey) ||
    !present(raw.relayServiceKid) ||
    !present(raw.relayServiceKey)
  ) {
    return {
      _tag: "invalid",
      message:
        "Alstead Connect settings are incomplete. Set ALSTEAD_AUTH_PUBLIC_URL, ALSTEAD_CONNECT_KEY_CURRENT_KID, ALSTEAD_CONNECT_KEY_CURRENT, ALSTEAD_CONNECT_RELAY_SERVICE_KID, and ALSTEAD_CONNECT_RELAY_SERVICE_KEY, or unset all of them.",
    };
  }
  const issuer = issuerFrom(raw.url);
  const current = publicKeyFromBase64Url(raw.currentKid, raw.currentKey);
  if (!issuer || !current) {
    return {
      _tag: "invalid",
      message: "Alstead Connect issuer or current key is invalid. Refusing to fall back to Clerk.",
    };
  }
  const previousSet = present(raw.previousKid) || present(raw.previousKey);
  if (previousSet && !(present(raw.previousKid) && present(raw.previousKey))) {
    return {
      _tag: "invalid",
      message:
        "Alstead Connect previous key is incomplete. Set both ALSTEAD_CONNECT_KEY_PREVIOUS_KID and ALSTEAD_CONNECT_KEY_PREVIOUS, or neither.",
    };
  }
  const previous =
    present(raw.previousKid) && present(raw.previousKey)
      ? publicKeyFromBase64Url(raw.previousKid, raw.previousKey)
      : undefined;
  if (previousSet && (!previous || previous.kid === current.kid)) {
    return {
      _tag: "invalid",
      message: "Alstead Connect previous key is invalid. Refusing to fall back to Clerk.",
    };
  }
  const issuerKeys = [current.rawPublicKey, ...(previous ? [previous.rawPublicKey] : [])];
  const relayServiceKey = relayServiceKeyFrom(raw.relayServiceKid, raw.relayServiceKey, issuerKeys);
  if (!relayServiceKey && relayServiceKeyFrom(raw.relayServiceKid, raw.relayServiceKey)) {
    return {
      _tag: "invalid",
      message:
        "ALSTEAD_CONNECT_RELAY_SERVICE_KEY has the same public key as ALSTEAD_CONNECT_KEY_CURRENT or ALSTEAD_CONNECT_KEY_PREVIOUS. Generate a separate Ed25519 key for the relay; Alstead refuses a relay key that matches its Connect signing key.",
    };
  }
  if (!relayServiceKey) {
    return {
      _tag: "invalid",
      message:
        "ALSTEAD_CONNECT_RELAY_SERVICE_KEY must be an Ed25519 private JWK with exactly kty, crv, x and d, whose d derives x, and ALSTEAD_CONNECT_RELAY_SERVICE_KID must be 1-64 letters, digits, _ or -. Refusing to start without a usable allowance signing key.",
    };
  }
  return {
    _tag: "alstead",
    alstead: {
      issuer,
      current,
      ...(previous ? { previous } : {}),
      relayServiceKey,
    },
  };
}

function invalid(message: string) {
  return Effect.fail(new Config.ConfigError(new ConfigProvider.SourceError({ message })));
}

export const loadRelayAuthSettings = Effect.gen(function* () {
  const url = Option.getOrUndefined(yield* Config.option(Config.String("ALSTEAD_AUTH_PUBLIC_URL")));
  const currentKid = Option.getOrUndefined(
    yield* Config.option(Config.String("ALSTEAD_CONNECT_KEY_CURRENT_KID")),
  );
  const currentKey = Option.getOrUndefined(
    yield* Config.option(Config.String("ALSTEAD_CONNECT_KEY_CURRENT")),
  );
  const previousKid = Option.getOrUndefined(
    yield* Config.option(Config.String("ALSTEAD_CONNECT_KEY_PREVIOUS_KID")),
  );
  const previousKey = Option.getOrUndefined(
    yield* Config.option(Config.String("ALSTEAD_CONNECT_KEY_PREVIOUS")),
  );
  const relayServiceKid = Option.getOrUndefined(
    yield* Config.option(Config.String("ALSTEAD_CONNECT_RELAY_SERVICE_KID")),
  );
  // Redacted so the deploy binds it as a Worker secret, never a plain var.
  const relayServiceKey = Option.getOrUndefined(
    yield* Config.option(Config.Redacted("ALSTEAD_CONNECT_RELAY_SERVICE_KEY")),
  );
  const resolved = resolveAlsteadConnectSettings({
    ...(url === undefined ? {} : { url }),
    ...(currentKid === undefined ? {} : { currentKid }),
    ...(currentKey === undefined ? {} : { currentKey }),
    ...(previousKid === undefined ? {} : { previousKid }),
    ...(previousKey === undefined ? {} : { previousKey }),
    ...(relayServiceKid === undefined ? {} : { relayServiceKid }),
    ...(relayServiceKey === undefined ? {} : { relayServiceKey: Redacted.value(relayServiceKey) }),
  });
  if (resolved._tag === "invalid") return yield* invalid(resolved.message);
  if (resolved._tag === "alstead") return { alstead: resolved.alstead };
  return {
    clerkSecretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
    clerkPublishableKey: yield* Config.String("CLERK_PUBLISHABLE_KEY"),
    clerkJwtAudience: yield* Config.String("CLERK_JWT_AUDIENCE"),
  };
});
