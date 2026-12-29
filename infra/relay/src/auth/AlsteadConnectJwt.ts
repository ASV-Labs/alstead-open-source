/**
 * Opt-in Alstead Connect JWT check. Keys come from configuration only.
 * This module does not fetch a JWKS URL from the token.
 */

import {
  CONNECT_AUDIENCE,
  CONNECT_FRAME_SCOPE,
  CONNECT_MANAGE_SCOPE,
  CONNECT_TOKEN_ALG,
  ENVIRONMENT_ID_PATTERN,
} from "@alstead/contracts/alsteadContract";

export const ALSTEAD_CONNECT_AUDIENCE = CONNECT_AUDIENCE;
/** Native, CLI and Alstead server-side tokens: manage links and open any linked environment. */
export const ALSTEAD_CONNECT_MANAGE_SCOPE = CONNECT_MANAGE_SCOPE;
/** The tunnel-origin Workshop iframe: may only open the environment named by `eid`. */
export const ALSTEAD_CONNECT_FRAME_SCOPE = CONNECT_FRAME_SCOPE;
export type AlsteadConnectScope =
  | typeof ALSTEAD_CONNECT_MANAGE_SCOPE
  | typeof ALSTEAD_CONNECT_FRAME_SCOPE;
export const ALSTEAD_BROWSER_TTL_SECONDS = 300;
export const ALSTEAD_MOBILE_TTL_SECONDS = 900;
/** Bounded forward clock-skew tolerance on `iat` when issuer clocks lead the relay slightly. */
export const ALSTEAD_CONNECT_CLOCK_SKEW_SECONDS = 5;

export type AlsteadConnectClientClass = "browser" | "mobile" | "shared";

export interface AlsteadConnectKey {
  readonly kid: string;
  readonly rawPublicKey: Uint8Array;
}

export interface AlsteadConnectVerifierConfig {
  readonly issuer: string;
  readonly current: AlsteadConnectKey;
  readonly previous?: AlsteadConnectKey;
}

export interface AlsteadConnectClaims {
  readonly sub: string;
  readonly wid: string;
  readonly sid: string;
  readonly scope: AlsteadConnectScope;
  /** Present exactly when scope is connect:frame. */
  readonly eid?: string;
  readonly jti: string;
  readonly iss: string;
  readonly aud: typeof ALSTEAD_CONNECT_AUDIENCE;
  readonly iat: number;
  readonly exp: number;
  readonly kid: string;
}

export type AlsteadConnectVerifyFailure =
  | "malformed"
  | "alg"
  | "typ"
  | "kid"
  | "jku"
  | "signature"
  | "issuer"
  | "audience"
  | "scope"
  | "claim"
  | "expired"
  | "lifetime";

export function normalizeAuthPublicUrl(value: string): string {
  return value.trim().replace(/\/+$/u, "");
}

export function publicKeyFromBase64Url(kid: string, value: string): AlsteadConnectKey | null {
  const rawPublicKey = decodeBase64Url(value);
  if (!rawPublicKey || rawPublicKey.byteLength !== 32 || kid.trim().length === 0) return null;
  return { kid: kid.trim(), rawPublicKey };
}

export function maxLifetimeSeconds(clientClass: AlsteadConnectClientClass): number {
  return clientClass === "browser" ? ALSTEAD_BROWSER_TTL_SECONDS : ALSTEAD_MOBILE_TTL_SECONDS;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = padded.replace(/-/gu, "+").replace(/_/gu, "/");
  try {
    const decoded = atob(binary);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requiredInt(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function audienceMatches(value: unknown): boolean {
  if (value === ALSTEAD_CONNECT_AUDIENCE) return true;
  return Array.isArray(value) && value.length === 1 && value[0] === ALSTEAD_CONNECT_AUDIENCE;
}

export async function verifyAlsteadConnectJwt(input: {
  readonly token: string;
  readonly config: AlsteadConnectVerifierConfig;
  readonly nowEpochSeconds: number;
  readonly clientClass: AlsteadConnectClientClass;
  /** Scopes this route accepts; anything else, including the retired `connect`, fails. */
  readonly scopes: ReadonlyArray<AlsteadConnectScope>;
}): Promise<
  { ok: true; claims: AlsteadConnectClaims } | { ok: false; reason: AlsteadConnectVerifyFailure }
> {
  const parts = input.token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature)
    return { ok: false, reason: "malformed" };
  const headerBytes = decodeBase64Url(encodedHeader);
  const payloadBytes = decodeBase64Url(encodedPayload);
  const signature = decodeBase64Url(encodedSignature);
  if (!headerBytes || !payloadBytes || !signature) return { ok: false, reason: "malformed" };
  const header = decodeJson(headerBytes);
  const payload = decodeJson(payloadBytes);
  if (!isRecord(header) || !isRecord(payload)) return { ok: false, reason: "malformed" };
  if ("jku" in header || "x5u" in header) return { ok: false, reason: "jku" };
  if (header.alg !== CONNECT_TOKEN_ALG) return { ok: false, reason: "alg" };
  if (header.typ !== "JWT") return { ok: false, reason: "typ" };
  const kid = requiredString(header, "kid");
  if (!kid) return { ok: false, reason: "kid" };
  const key =
    input.config.current.kid === kid
      ? input.config.current
      : input.config.previous?.kid === kid
        ? input.config.previous
        : null;
  if (!key || key.rawPublicKey.byteLength !== 32) return { ok: false, reason: "kid" };

  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    asBuffer(key.rawPublicKey),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const signed = await crypto.subtle.verify(
    "Ed25519",
    cryptoKey,
    asBuffer(signature),
    signingInput,
  );
  if (!signed) return { ok: false, reason: "signature" };

  const iss = requiredString(payload, "iss");
  if (iss !== normalizeAuthPublicUrl(input.config.issuer)) return { ok: false, reason: "issuer" };
  if (!audienceMatches(payload.aud)) return { ok: false, reason: "audience" };
  const scope = input.scopes.find((accepted) => accepted === payload.scope);
  if (!scope) return { ok: false, reason: "scope" };
  // A frame token is useless without its binding; a management token must not carry one.
  const eid = payload.eid;
  let binding: string | undefined;
  if (scope === ALSTEAD_CONNECT_FRAME_SCOPE) {
    if (typeof eid !== "string" || !ENVIRONMENT_ID_PATTERN.test(eid))
      return { ok: false, reason: "claim" };
    binding = eid;
  } else if (eid !== undefined) return { ok: false, reason: "claim" };
  const sub = requiredString(payload, "sub");
  const wid = requiredString(payload, "wid");
  const sid = requiredString(payload, "sid");
  const jti = requiredString(payload, "jti");
  const iat = requiredInt(payload, "iat");
  const exp = requiredInt(payload, "exp");
  if (!sub || !wid || !sid || !jti || iat === null || exp === null)
    return { ok: false, reason: "claim" };
  if (
    exp <= input.nowEpochSeconds ||
    iat > input.nowEpochSeconds + ALSTEAD_CONNECT_CLOCK_SKEW_SECONDS
  )
    return { ok: false, reason: "expired" };
  // Frame tokens are browser tokens wherever they are presented.
  const maxLifetime =
    scope === ALSTEAD_CONNECT_FRAME_SCOPE
      ? ALSTEAD_BROWSER_TTL_SECONDS
      : maxLifetimeSeconds(input.clientClass);
  if (exp - iat > maxLifetime) return { ok: false, reason: "lifetime" };

  return {
    ok: true,
    claims: {
      sub,
      wid,
      sid,
      scope,
      ...(binding === undefined ? {} : { eid: binding }),
      jti,
      iss,
      aud: ALSTEAD_CONNECT_AUDIENCE,
      iat,
      exp,
      kid,
    },
  };
}
