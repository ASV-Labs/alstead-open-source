/**
 * When a failed Alstead token refresh ends the phone's session, and when it only waits and tries
 * again. Only Alstead's token endpoint refusing the refresh token signs out: a dropped network,
 * a timeout or a 5xx keeps the session, the account's computers and push registration.
 */

/** Alstead's token endpoint refused the refresh token (OAuth 400 such as invalid_grant, or 401). */
export class AlsteadTokenRejectedError extends Error {
  constructor(readonly status: number) {
    super("Alstead did not accept this sign-in. Sign in again.");
    this.name = "AlsteadTokenRejectedError";
  }
}

/** The refresh did not get an answer it can act on; the session stays and is retried. */
export class AlsteadTokenUnavailableError extends Error {
  constructor(readonly status?: number) {
    super("Unable to reach Alstead. Check your connection and try again.");
    this.name = "AlsteadTokenUnavailableError";
  }
}

/** The error for a token endpoint response that was not ok. */
export function tokenEndpointError(status: number): Error {
  return status === 400 || status === 401
    ? new AlsteadTokenRejectedError(status)
    : new AlsteadTokenUnavailableError(status);
}

/** Whether a failed refresh means the session is over, rather than Alstead being out of reach. */
export function isAuthoritativeTokenRejection(cause: unknown): boolean {
  return cause instanceof AlsteadTokenRejectedError;
}

/** How long a token request may take before it counts as a transient failure. */
export const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 5 * 60_000;

/** Delay before retry number `attempt` (0-based): doubling from 2 seconds, capped at 5 minutes. */
export function refreshRetryDelayMs(attempt: number): number {
  return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.max(0, attempt));
}

export type RefreshFailurePlan =
  | { readonly kind: "sign_out" }
  | { readonly kind: "retry"; readonly attempt: number; readonly notBefore: number };

/** What to do after refresh attempt number `attempt` (0-based) failed with `cause` at `now`. */
export function planRefreshFailure(input: {
  readonly cause: unknown;
  readonly attempt: number;
  readonly now: number;
}): RefreshFailurePlan {
  if (isAuthoritativeTokenRejection(input.cause)) return { kind: "sign_out" };
  return {
    kind: "retry",
    attempt: input.attempt + 1,
    notBefore: input.now + refreshRetryDelayMs(input.attempt),
  };
}

/**
 * The access token to hand out while a refresh cannot happen (backing off or just failed): the
 * current one while it has not expired, so a brief outage near expiry costs nothing.
 */
export function accessTokenWhileUnrefreshed(
  session: { readonly access: string; readonly expiresAt: number },
  now: number,
): string | null {
  return session.access && session.expiresAt > now ? session.access : null;
}

/** Maximum accepted OAuth token lifetime (one year in seconds). */
const MAX_EXPIRES_IN_SECONDS = 365 * 24 * 60 * 60;

/** Validate the token endpoint payload and reject empty tokens or unreasonable lifetimes. */
export function parseTokenEndpointResponse(result: unknown): {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_in: number;
} {
  if (typeof result !== "object" || result === null) {
    throw new Error("Invalid Alstead response");
  }
  const record = result as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  };
  if (
    typeof record.access_token !== "string" ||
    record.access_token.trim().length === 0 ||
    typeof record.refresh_token !== "string" ||
    record.refresh_token.trim().length === 0 ||
    typeof record.expires_in !== "number" ||
    !Number.isFinite(record.expires_in) ||
    record.expires_in <= 0 ||
    record.expires_in > MAX_EXPIRES_IN_SECONDS ||
    !Number.isFinite(record.expires_in * 1000)
  ) {
    throw new Error("Invalid Alstead response");
  }
  return {
    access_token: record.access_token,
    refresh_token: record.refresh_token,
    expires_in: record.expires_in,
  };
}

/** Prefer the newest rotated refresh token when revoking on sign-out. */
export function selectRevocationRefreshToken(
  latestRefresh: string | null,
  sessionRefresh: string | null | undefined,
): string | null {
  return latestRefresh ?? sessionRefresh ?? null;
}
