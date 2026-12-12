import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";

import {
  filterRelayResponse,
  relayLinkRefusal,
  relayRequestError,
  shouldRetryRelayRequest,
} from "./relayResponse.ts";

const response = (
  status: number,
  body: string | Record<string, unknown>,
  headers?: Record<string, string>,
) =>
  HttpClientResponse.fromWeb(
    HttpClientRequest.post("https://relay.example.test/v1/client/environment-links"),
    typeof body === "string"
      ? new Response(body, { status, ...(headers ? { headers } : {}) })
      : Response.json(body, { status, ...(headers ? { headers } : {}) }),
  );

it("reports a transport failure category without exposing request or cause details", () => {
  const error = relayRequestError(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.post("https://relay.example.test/link?token=private-token"),
        description: "private transport details",
        cause: new Error("private cause details"),
      }),
    }),
  );

  expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
  expect(error.message).toContain("TransportError");
  expect(error.message).toContain("network connection");
  expect(error.message).not.toContain("relay.example.test");
  expect(error.message).not.toContain("private");
  expect(shouldRetryRelayRequest(error)).toBe(true);
});

it.effect("reports the tunnel limit and relay trace instead of a generic 403", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      response(403, {
        _tag: "RelayEnvironmentLinkLimitExceededError",
        code: "environment_link_limit_exceeded",
        maxTunnels: 3,
        traceId: "trace-limit",
      }),
    ).pipe(Effect.mapError(relayRequestError), Effect.flip);

    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "forbidden" });
    expect(error.message).toContain("at most 3 tunnels");
    expect(error.message).toContain("Deregister an unused computer");
    expect(error.message).toContain("Trace ID: trace-limit");
  }),
);

it.effect("makes revoked authorization actionable and non-retryable", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      response(401, {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_bearer",
        traceId: "trace-auth",
      }),
    ).pipe(Effect.mapError(relayRequestError), Effect.flip);

    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unauthorized" });
    expect(error.message).toContain("invalid_bearer");
    expect(error.message).toContain("alstead connect login");
    expect(error.message).toContain("Trace ID: trace-auth");
  }),
);

it.effect.each([
  { linkRefusal: "link_revoked", refusal: "removed" },
  { linkRefusal: "link_not_found", refusal: "removed" },
  { linkRefusal: "allowance_denied", refusal: "allowance_denied" },
  { linkRefusal: "proof_rejected", refusal: "proof_rejected" },
  // A refusal from a newer relay, and an older relay that names none, are never removal.
  { linkRefusal: "link_paused_by_a_newer_relay", refusal: "unspecified" },
  { linkRefusal: undefined, refusal: "unspecified" },
])(
  "reads the relay's auth_invalid linkRefusal $linkRefusal as $refusal",
  ({ linkRefusal, refusal }) =>
    Effect.gen(function* () {
      const error = yield* filterRelayResponse(
        response(401, {
          _tag: "RelayAuthInvalidError",
          code: "auth_invalid",
          reason: "not_authorized",
          ...(linkRefusal ? { linkRefusal } : {}),
          traceId: "trace-refusal",
        }),
      ).pipe(Effect.flip);

      expect(error).toMatchObject({ rejection: "unauthorized", relayCode: "auth_invalid" });
      expect(relayLinkRefusal(error)).toBe(refusal);
    }),
);

it.effect("names the clock when the relay rejected this computer's proof", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      response(401, {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "not_authorized",
        linkRefusal: "proof_rejected",
        traceId: "trace-proof",
      }),
    ).pipe(Effect.flip);

    expect(error.message).toContain("date and time");
    expect(error.message).not.toContain("alstead connect logout");
  }),
);

it.effect("is not a link refusal unless the relay's own body says auth_invalid", () =>
  Effect.gen(function* () {
    const proxy = yield* filterRelayResponse(response(401, "<html>proxy login</html>")).pipe(
      Effect.flip,
    );
    expect(relayLinkRefusal(proxy)).toBeNull();
    const unavailable = yield* filterRelayResponse(response(503, "unavailable")).pipe(Effect.flip);
    expect(relayLinkRefusal(unavailable)).toBeNull();
  }),
);

it.effect("reports an unrecognized access denial without printing its response body", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      response(403, "<html>private upstream details</html>", {
        "content-type": "text/html",
        "cf-ray": "abcdef1234-IAD",
      }),
    ).pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "forbidden" });
    expect(error.message).toContain("HTTP 403");
    expect(error.message).toContain("proxy or firewall");
    expect(error.message).toContain("Cloudflare Ray ID: abcdef1234-IAD");
    expect(error.message).not.toContain("private upstream details");
  }),
);

it.effect.each([408, 429, 500, 502, 503, 504])(
  "keeps transient HTTP %s failures retryable",
  (status) =>
    Effect.gen(function* () {
      const error = yield* filterRelayResponse(response(status, "unavailable")).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
      expect(error.message).toContain(`HTTP ${status}`);
    }),
);

it.effect.each([
  { status: 401, attempts: 1 },
  { status: 403, attempts: 1 },
  { status: 429, attempts: 2 },
  { status: 503, attempts: 2 },
])("stops rejected startup links but retries temporary failures: $status", ({ status, attempts }) =>
  Effect.gen(function* () {
    let requests = 0;
    const result = yield* Effect.suspend(() => {
      requests++;
      return filterRelayResponse(response(requests === 1 ? status : 200, "{}"));
    }).pipe(
      Effect.mapError(relayRequestError),
      Effect.retry({ while: shouldRetryRelayRequest, times: 1 }),
      Effect.result,
    );
    expect(requests).toBe(attempts);
    expect(result._tag).toBe(attempts === 1 ? "Failure" : "Success");
  }),
);

it.effect("keeps the relay failure reason and trace when tunnel cleanup fails", () =>
  Effect.gen(function* () {
    const error = yield* filterRelayResponse(
      response(500, {
        _tag: "RelayInternalError",
        code: "internal_error",
        reason: "upstream_unavailable",
        traceId: "trace-cleanup",
      }),
    ).pipe(Effect.flip);

    expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
    expect(error.message).toContain("upstream_unavailable");
    expect(error.message).toContain("Trace ID: trace-cleanup");
  }),
);

it.effect("leaves successful response bodies available to their decoder", () =>
  Effect.gen(function* () {
    const result = yield* filterRelayResponse(response(200, '{"ok":true}'));
    expect(yield* result.json).toEqual({ ok: true });
  }),
);
