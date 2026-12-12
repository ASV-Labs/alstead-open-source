import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { relayLinkRefusal } from "./relayResponse.ts";

export type ManagedTunnelRegistrationResult =
  | { readonly status: "not_linked" | "ready" | "unavailable" | "superseded" }
  | {
      readonly status: "recovery_required";
      readonly config: RelayManagedEndpointRuntimeConfig;
    };

export type ManagedTunnelStartupAction =
  | { readonly action: "none" }
  | { readonly action: "reconcile_link" }
  | {
      readonly action: "request_recovery";
      readonly config: RelayManagedEndpointRuntimeConfig;
    };

export function managedTunnelStartupAction(input: {
  readonly wantsCliLink: boolean;
  readonly registration: ManagedTunnelRegistrationResult;
}): ManagedTunnelStartupAction {
  if (input.registration.status === "recovery_required") {
    return {
      action: "request_recovery",
      config: input.registration.config,
    };
  }
  if (input.wantsCliLink && input.registration.status === "not_linked") {
    return { action: "reconcile_link" };
  }
  return { action: "none" };
}

// After this window the host can start its stored connector config while
// registration keeps retrying to reconcile the origin when the relay returns.
const MANAGED_TUNNEL_REGISTRATION_RETRY_WINDOW = Duration.minutes(10);

/**
 * How often to ask again after the relay refused this computer's link but kept
 * it, for a reason a quick retry won't fix: the owner's plan doesn't admit it,
 * or an older relay that doesn't say why.
 */
export const MANAGED_TUNNEL_REFUSED_RETRY_INTERVAL = Duration.minutes(15);

/** The relay refused this computer's link without removing it: keep the link and ask again. */
export const isKeptLinkRefusal = (error: unknown): boolean => {
  const refusal = relayLinkRefusal(error);
  return refusal !== null && refusal !== "removed";
};

/**
 * Retry schedule for tunnel registration and recovery: exponential backoff to
 * 30 seconds, or `MANAGED_TUNNEL_REFUSED_RETRY_INTERVAL` after a plan refusal
 * or an unexplained one. A rejected proof keeps the normal backoff so a fixed
 * clock recovers quickly.
 */
export const managedTunnelRetrySchedule = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration, input }) => {
    const refusal = relayLinkRefusal(input);
    return Effect.succeed(
      refusal === "allowance_denied" || refusal === "unspecified"
        ? MANAGED_TUNNEL_REFUSED_RETRY_INTERVAL
        : Duration.min(duration, Duration.seconds(30)),
    );
  }),
  Schedule.jittered,
);

export const retryManagedTunnelRegistration = <A, E, R>(
  registration: Effect.Effect<A, E, R>,
  isRetryable: (error: E) => boolean,
  onRetryWindowExhausted?: Effect.Effect<void, never, R>,
) => {
  const withinWindow = (retryWithinWindow: (error: E) => boolean) =>
    registration.pipe(
      Effect.retry({
        while: retryWithinWindow,
        schedule: managedTunnelRetrySchedule.pipe(
          Schedule.upTo({ duration: MANAGED_TUNNEL_REGISTRATION_RETRY_WINDOW }),
        ),
      }),
    );
  if (onRetryWindowExhausted === undefined) return withinWindow(isRetryable);
  // A relay that refused the link but kept it won't change its mind within the
  // window, so the stored connector starts at once while registration retries.
  return withinWindow((error) => isRetryable(error) && !isKeptLinkRefusal(error)).pipe(
    Effect.catchIf(isRetryable, () =>
      onRetryWindowExhausted.pipe(
        Effect.andThen(
          registration.pipe(
            Effect.retry({ while: isRetryable, schedule: managedTunnelRetrySchedule }),
          ),
        ),
      ),
    ),
  );
};

// A host asks the relay for a replacement tunnel at most this often. Every
// managed host shares one relay, so a host stuck in a bad loop must not turn
// into a fleet-wide request storm.
export const MANAGED_TUNNEL_RECOVERY_COOLDOWN = Duration.minutes(2);

// Existing hosts register on their first boot after an upgrade, and desktop
// auto-update delivers that boot to many hosts at once. Spread the first
// registration so the relay and Cloudflare see a ramp instead of a spike.
export const MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER = Duration.seconds(30);
