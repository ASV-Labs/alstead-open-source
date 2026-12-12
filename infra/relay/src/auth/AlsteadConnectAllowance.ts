/**
 * How many computers an owner may link, asked of Alstead over a signed HTTPS call
 * (`POST /api/connect/allowance`, contract section 9a). The relay never reads Alstead's database;
 * its own database holds relay state only.
 *
 * `read` never fails. An answer is either authoritative (a well-formed 200 from Alstead) or
 * unavailable. Admission denies a new link, connect or recovery on unavailable; the downgrade
 * sweep releases nothing on it.
 */
import {
  CONNECT_ALLOWANCE_MAX_AGE_SECONDS,
  CONNECT_ALLOWANCE_METHOD,
  CONNECT_ALLOWANCE_OWNER_ID_PATTERN,
  CONNECT_ALLOWANCE_PATH,
  CONNECT_RELAY_KID_HEADER,
  CONNECT_RELAY_SIGNATURE_HEADER,
  connectAllowanceSigningInput,
} from "@t3tools/contracts/alsteadContract";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";

export type ConnectAllowance = 0 | 1;

export type ConnectAllowanceUnavailableReason =
  | "not_configured"
  | "invalid_owner"
  | "signing"
  | "transport"
  | "timeout"
  | "status"
  | "malformed";

export type ConnectAllowanceAnswer =
  | {
      readonly _tag: "Authoritative";
      readonly allowance: ConnectAllowance;
      /** How long this answer may be reused, already capped at the contract's 60 seconds. */
      readonly maxAgeSeconds: number;
    }
  | {
      readonly _tag: "Unavailable";
      readonly reason: ConnectAllowanceUnavailableReason;
      readonly status?: number;
      /** Alstead's stable `error` code, when a non-200 carried one. */
      readonly error?: string;
    };

export const ALLOWANCE_REQUEST_TIMEOUT = Duration.seconds(3);
/** A valid answer is about 30 bytes. Anything past this is not an answer. */
const MAX_RESPONSE_BYTES = 1024;
const NONCE_BYTES = 16;
/** Bounds per-isolate memory; the oldest entry goes first. */
const CACHE_LIMIT = 10_000;
/**
 * A 0 is reused for at most this long, whatever `max_age` says, so someone who just upgraded is
 * not refused for a full minute. A 1 keeps the contract's `max_age`.
 */
export const ZERO_ALLOWANCE_MAX_AGE_SECONDS = 10;

export function admissionFromAllowance(answer: ConnectAllowanceAnswer): "admit" | "deny" {
  return answer._tag === "Authoritative" && answer.allowance === 1 ? "admit" : "deny";
}

export interface ConnectLinkRow {
  readonly environmentId: string;
  readonly createdAt: string;
}

/** Keep the newest links that fit the allowance. Release the older remainder, oldest first. */
export function linksToRelease(
  links: readonly ConnectLinkRow[],
  allowance: ConnectAllowance,
): readonly ConnectLinkRow[] {
  const ordered = [...links].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const overflow = ordered.length - allowance;
  if (overflow <= 0) return [];
  return ordered.slice(0, overflow);
}

/** Key order is part of the bytes that get hashed; keep it owner_id, iat, nonce. */
export function allowanceRequestBody(input: {
  readonly ownerId: string;
  readonly iat: number;
  readonly nonce: string;
}): string {
  return JSON.stringify({ owner_id: input.ownerId, iat: input.iat, nonce: input.nonce });
}

export interface SignedAllowanceRequest {
  /** The exact bytes that were hashed. Send these, not a re-serialization. */
  readonly body: Uint8Array<ArrayBuffer>;
  readonly bodySha256: string;
  readonly signingInput: string;
  readonly signature: string;
}

export function importRelayServiceKey(
  subtle: SubtleCrypto,
  key: { readonly x: string; readonly d: Redacted.Redacted<string> },
): Promise<CryptoKey> {
  return subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: key.x, d: Redacted.value(key.d) },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

export async function signAllowanceRequest(input: {
  readonly subtle: SubtleCrypto;
  readonly key: CryptoKey;
  readonly ownerId: string;
  readonly iat: number;
  readonly nonce: string;
}): Promise<SignedAllowanceRequest> {
  const encoder = new TextEncoder();
  const body = encoder.encode(allowanceRequestBody(input));
  const bodySha256 = Base64Url.encode(new Uint8Array(await input.subtle.digest("SHA-256", body)));
  const signingInput = connectAllowanceSigningInput({
    method: CONNECT_ALLOWANCE_METHOD,
    path: CONNECT_ALLOWANCE_PATH,
    iat: input.iat,
    nonce: input.nonce,
    bodySha256,
  });
  const signature = Base64Url.encode(
    new Uint8Array(await input.subtle.sign("Ed25519", input.key, encoder.encode(signingInput))),
  );
  return { body, bodySha256, signingInput, signature };
}

const unavailable = (
  reason: ConnectAllowanceUnavailableReason,
  extra?: { readonly status?: number; readonly error?: string },
): ConnectAllowanceAnswer => ({ _tag: "Unavailable", reason, ...extra });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Only `{"allowance":0|1,"max_age":<non-negative integer>}` with status 200 is an answer. */
export function parseAllowanceResponse(status: number, text: string): ConnectAllowanceAnswer {
  const parsed = parseJson(text);
  const record =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  if (status !== 200) {
    const error = record?.error;
    return unavailable("status", {
      status,
      ...(typeof error === "string" && /^[a-z_]{1,40}$/u.test(error) ? { error } : {}),
    });
  }
  if (!record || Object.keys(record).sort().join(",") !== "allowance,max_age") {
    return unavailable("malformed", { status });
  }
  const { allowance, max_age: maxAge } = record;
  if (allowance !== 0 && allowance !== 1) return unavailable("malformed", { status });
  if (typeof maxAge !== "number" || !Number.isSafeInteger(maxAge) || maxAge < 0) {
    return unavailable("malformed", { status });
  }
  return {
    _tag: "Authoritative",
    allowance,
    maxAgeSeconds: Math.min(maxAge, CONNECT_ALLOWANCE_MAX_AGE_SECONDS),
  };
}

class ResponseTooLarge {
  readonly _tag = "ResponseTooLarge";
}

function readBoundedText(response: HttpClientResponse.HttpClientResponse) {
  return Effect.gen(function* () {
    const declared = response.headers["content-length"];
    if (declared !== undefined && Number(declared) > MAX_RESPONSE_BYTES) {
      return yield* Effect.fail(new ResponseTooLarge());
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.byteLength;
        if (total > MAX_RESPONSE_BYTES) return Effect.fail(new ResponseTooLarge());
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  });
}

export interface AllowanceReadOptions {
  /**
   * Skip the cached answer and ask Alstead now. Anything that releases or revokes a link sets it:
   * teardown follows only a live authoritative answer. The live answer still refreshes the cache.
   */
  readonly bypassCache?: boolean;
}

export class AlsteadConnectAllowance extends Context.Service<
  AlsteadConnectAllowance,
  {
    readonly read: (
      ownerId: string,
      options?: AllowanceReadOptions,
    ) => Effect.Effect<ConnectAllowanceAnswer>;
  }
>()("t3code-relay/auth/AlsteadConnectAllowance") {}

export const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const alstead = config.alstead;
  if (!alstead) {
    return AlsteadConnectAllowance.of({
      read: () => Effect.succeed(unavailable("not_configured")),
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const { subtle } = yield* WebCrypto.WebCrypto;
  const crypto = yield* Crypto.Crypto;
  const url = `${alstead.issuer}${CONNECT_ALLOWANCE_PATH}`;
  const kid = alstead.relayServiceKey.kid;

  // Imported once per isolate; a failed import is retried on the next call.
  let signingKey: Promise<CryptoKey> | undefined;
  const key = Effect.tryPromise(() => {
    signingKey ??= importRelayServiceKey(subtle, alstead.relayServiceKey).catch((cause) => {
      signingKey = undefined;
      throw cause;
    });
    return signingKey;
  });

  const cache = new Map<
    string,
    { readonly allowance: ConnectAllowance; readonly expiresAt: number }
  >();
  const remember = (ownerId: string, answer: ConnectAllowanceAnswer, now: number) => {
    if (answer._tag !== "Authoritative" || answer.maxAgeSeconds <= 0) return;
    const maxAgeSeconds =
      answer.allowance === 0
        ? Math.min(answer.maxAgeSeconds, ZERO_ALLOWANCE_MAX_AGE_SECONDS)
        : answer.maxAgeSeconds;
    cache.delete(ownerId);
    cache.set(ownerId, {
      allowance: answer.allowance,
      expiresAt: now + maxAgeSeconds * 1000,
    });
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
  };

  const ask = (ownerId: string, now: number) =>
    Effect.gen(function* () {
      const signed = yield* Effect.gen(function* () {
        const nonce = Base64Url.encode(yield* crypto.randomBytes(NONCE_BYTES));
        const cryptoKey = yield* key;
        return yield* Effect.tryPromise(() =>
          signAllowanceRequest({
            subtle,
            key: cryptoKey,
            ownerId,
            iat: Math.floor(now / 1000),
            nonce,
          }),
        );
      }).pipe(Effect.option);
      if (Option.isNone(signed)) return unavailable("signing");

      const request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders({
          [CONNECT_RELAY_KID_HEADER]: kid,
          [CONNECT_RELAY_SIGNATURE_HEADER]: signed.value.signature,
        }),
        HttpClientRequest.bodyUint8Array(signed.value.body, "application/json"),
      );
      const outcome = yield* httpClient.execute(request).pipe(
        Effect.flatMap((response) =>
          readBoundedText(response).pipe(
            Effect.map((text) => parseAllowanceResponse(response.status, text)),
            // An unreadable or oversized body is never an answer; keep the status for the log.
            Effect.orElseSucceed(() =>
              response.status === 200
                ? unavailable("malformed", { status: 200 })
                : unavailable("status", { status: response.status }),
            ),
          ),
        ),
        Effect.orElseSucceed(() => unavailable("transport")),
        // A redirect would send a signed request somewhere Alstead never named.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeoutOption(ALLOWANCE_REQUEST_TIMEOUT),
      );
      return Option.getOrElse(outcome, () => unavailable("timeout"));
    });

  return AlsteadConnectAllowance.of({
    read: Effect.fn("relay.alstead.connect_allowance")(function* (
      ownerId: string,
      options?: AllowanceReadOptions,
    ) {
      if (!CONNECT_ALLOWANCE_OWNER_ID_PATTERN.test(ownerId)) return unavailable("invalid_owner");
      const now = yield* Clock.currentTimeMillis;
      const hit = options?.bypassCache === true ? undefined : cache.get(ownerId);
      if (hit && hit.expiresAt > now) {
        yield* Effect.annotateCurrentSpan({ "relay.alstead.allowance.cache": "hit" });
        return {
          _tag: "Authoritative" as const,
          allowance: hit.allowance,
          maxAgeSeconds: Math.ceil((hit.expiresAt - now) / 1000),
        };
      }
      if (hit) cache.delete(ownerId);
      const answer = yield* ask(ownerId, now);
      remember(ownerId, answer, now);
      yield* Effect.annotateCurrentSpan({
        "relay.alstead.allowance.cache": options?.bypassCache === true ? "bypass" : "miss",
        "relay.alstead.allowance.outcome":
          answer._tag === "Authoritative" ? String(answer.allowance) : answer.reason,
      });
      if (answer._tag === "Unavailable") {
        yield* Effect.logWarning("Alstead allowance unavailable", {
          reason: answer.reason,
          ...(answer.status === undefined ? {} : { status: answer.status }),
          ...(answer.error === undefined ? {} : { error: answer.error }),
        });
      }
      return answer;
    }),
  });
});

export const layer = Layer.effect(AlsteadConnectAllowance, make);
