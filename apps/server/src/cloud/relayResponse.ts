import { isRelayAuthLinkRefusal, RelayProtectedError } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { isHttpClientError } from "effect/http/HttpClientError";

/**
 * A relay request that did not succeed. `unavailable` means it may succeed on
 * retry; the relay refused the other kinds. The description is safe to show:
 * it carries the relay's own explanation and trace ID, never request details.
 */
export class RelayRequestError extends Schema.TaggedError<RelayRequestError>()(
  "RelayRequestError",
  {
    rejection: Schema.Literals(["unauthorized", "forbidden", "rejected", "unavailable"]),
    description: Schema.String,
    /**
     * The `code` of the relay's own typed error body, when it sent one. Absent
     * when the failing answer came from something in between (a proxy, a
     * captive portal) or never arrived.
     */
    relayCode: Schema.optional(Schema.String),
    /**
     * The relay's `linkRefusal` beside `auth_invalid`, as sent: older relays
     * omit it and newer ones may send values this build doesn't know.
     */
    relayLinkRefusal: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.description;
  }
}

const isRelayRequestError = Schema.is(RelayRequestError);

export function relayRequestError(cause: unknown): RelayRequestError {
  return isRelayRequestError(cause)
    ? cause
    : new RelayRequestError({
        rejection: "unavailable",
        description: `Could not reach managed remote access. ${isHttpClientError(cause) ? `The relay request failed (${cause.reason._tag}).` : "The relay returned an unexpected response."} Check this computer's network connection, then retry.`,
      });
}

/**
 * What the relay meant by refusing this environment's own credential or proof
 * with its typed `auth_invalid` 401, or null for any other failure.
 *
 * - `removed`: the relay said the link is revoked or was never found. The only
 *   answer that may make a server forget its link.
 * - `allowance_denied`: the owner's plan doesn't admit the link right now.
 * - `proof_rejected`: the signed proof failed, usually this computer's clock.
 * - `unspecified`: an older relay that names no refusal, or one this build
 *   doesn't know. The relay sends the same 401 for every cause above, so this
 *   is never read as removal.
 */
export type RelayLinkRefusal = "removed" | "allowance_denied" | "proof_rejected" | "unspecified";

export const relayLinkRefusal = (error: unknown): RelayLinkRefusal | null => {
  if (
    !isRelayRequestError(error) ||
    error.rejection !== "unauthorized" ||
    error.relayCode !== "auth_invalid"
  ) {
    return null;
  }
  const refusal = error.relayLinkRefusal;
  if (!isRelayAuthLinkRefusal(refusal)) return "unspecified";
  switch (refusal) {
    case "link_revoked":
    case "link_not_found":
      return "removed";
    case "allowance_denied":
    case "proof_rejected":
      return refusal;
  }
};

/** Whether a failure may succeed on retry: anything but a relay refusal. */
export const shouldRetryRelayRequest = (error: unknown): boolean =>
  !isRelayRequestError(error) || error.rejection === "unavailable";

function recoveryHint(error: RelayProtectedError): string {
  switch (error._tag) {
    case "RelayEnvironmentLinkLimitExceededError":
      return "Deregister an unused computer from managed remote access, then restart Alstead Workshop on this computer.";
    case "RelayAuthInvalidError":
      if (error.linkRefusal === "proof_rejected") {
        return "Check this machine's date and time, then restart Alstead Workshop.";
      }
      if (error.linkRefusal === "allowance_denied") {
        return "Your Alstead plan doesn't include remote access for this computer right now. It reconnects on its own once it does.";
      }
      return "Run `alstead connect login` to check this machine's authorization. If the stored credential was revoked, sign out with `alstead connect logout`, then run `alstead connect` again. Restart Alstead Workshop after signing in.";
    case "RelayEnvironmentLinkProofExpiredError":
    case "RelayEnvironmentLinkProofInvalidError":
      return "Check this machine's date and time, update Alstead Workshop, then restart it.";
    default:
      return "Retry when the relay is available. If this continues, include the trace ID when reporting it.";
  }
}

/** Preserve relay diagnostics before converting permanent rejections into non-retryable errors. */
export const filterRelayResponse = Effect.fn("cloud.filter_relay_response")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status >= 200 && response.status < 300) return response;
  const decoded = yield* HttpClientResponse.schemaBodyJson(RelayProtectedError)(response).pipe(
    Effect.option,
  );
  const ray = response.headers["cf-ray"];
  const requestId = ray && /^[a-zA-Z0-9-]{1,128}$/.test(ray) ? ` Cloudflare Ray ID: ${ray}.` : "";
  const description = Option.isSome(decoded)
    ? `Managed remote access: ${decoded.value.message}. ${recoveryHint(decoded.value)} Trace ID: ${decoded.value.traceId}.`
    : `Managed remote access returned HTTP ${response.status} without a recognized error response. Check any proxy or firewall restrictions, then restart Alstead Workshop.${requestId}`;

  const relayCode = Option.isSome(decoded)
    ? {
        relayCode: decoded.value.code,
        ...(decoded.value._tag === "RelayAuthInvalidError" &&
        decoded.value.linkRefusal !== undefined
          ? { relayLinkRefusal: decoded.value.linkRefusal }
          : {}),
      }
    : {};

  if (response.status === 401) {
    return yield* new RelayRequestError({ rejection: "unauthorized", description, ...relayCode });
  }
  if (response.status === 403) {
    return yield* new RelayRequestError({ rejection: "forbidden", description, ...relayCode });
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    response.status !== 429
  ) {
    return yield* new RelayRequestError({ rejection: "rejected", description, ...relayCode });
  }
  return yield* new RelayRequestError({ rejection: "unavailable", description, ...relayCode });
});
