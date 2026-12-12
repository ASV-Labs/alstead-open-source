import { describe, expect, it } from "vite-plus/test";

import {
  accessTokenWhileUnrefreshed,
  AlsteadTokenRejectedError,
  AlsteadTokenUnavailableError,
  isAuthoritativeTokenRejection,
  planRefreshFailure,
  refreshRetryDelayMs,
  tokenEndpointError,
} from "./alsteadTokenRefresh";

describe("Alstead token refresh failures", () => {
  it("signs out only when the token endpoint refuses the refresh token", () => {
    for (const status of [400, 401]) {
      const cause = tokenEndpointError(status);
      expect(cause).toBeInstanceOf(AlsteadTokenRejectedError);
      expect(planRefreshFailure({ cause, attempt: 0, now: 0 })).toEqual({ kind: "sign_out" });
    }
  });

  it("keeps the session and backs off on network failures, timeouts and server errors", () => {
    const transient: Array<unknown> = [
      new TypeError("Network request failed"),
      new AlsteadTokenUnavailableError(),
      tokenEndpointError(500),
      tokenEndpointError(502),
      tokenEndpointError(503),
      tokenEndpointError(429),
      new Error("Invalid Alstead response"),
    ];
    for (const cause of transient) {
      expect(isAuthoritativeTokenRejection(cause)).toBe(false);
      expect(planRefreshFailure({ cause, attempt: 0, now: 1_000 })).toEqual({
        kind: "retry",
        attempt: 1,
        notBefore: 3_000,
      });
    }
  });

  it("doubles the wait between retries up to five minutes", () => {
    expect([0, 1, 2, 3].map(refreshRetryDelayMs)).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(refreshRetryDelayMs(20)).toBe(300_000);
    const cause = new TypeError("Network request failed");
    expect(planRefreshFailure({ cause, attempt: 3, now: 0 })).toEqual({
      kind: "retry",
      attempt: 4,
      notBefore: 16_000,
    });
  });

  it("hands out the current access token until it expires while a refresh cannot happen", () => {
    expect(accessTokenWhileUnrefreshed({ access: "token", expiresAt: 10_000 }, 9_000)).toBe(
      "token",
    );
    expect(accessTokenWhileUnrefreshed({ access: "token", expiresAt: 10_000 }, 10_000)).toBeNull();
    // A session restored on a cold start has no access token until Alstead answers.
    expect(accessTokenWhileUnrefreshed({ access: "", expiresAt: 0 }, 0)).toBeNull();
  });
});
