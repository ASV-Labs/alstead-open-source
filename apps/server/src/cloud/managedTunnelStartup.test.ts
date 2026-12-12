import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  managedTunnelStartupAction,
  retryManagedTunnelRegistration,
} from "./managedTunnelStartup.ts";
import { RelayRequestError } from "./relayResponse.ts";

const relayRefusal = (relayLinkRefusal?: string) =>
  new RelayRequestError({
    rejection: "unauthorized",
    description: "refused",
    relayCode: "auth_invalid",
    ...(relayLinkRefusal === undefined ? {} : { relayLinkRefusal }),
  });

describe("managedTunnelStartupAction", () => {
  const config = {
    providerKind: "cloudflare_tunnel" as const,
    connectorToken: "connector-token",
    tunnelId: "tunnel-1",
  };

  it("requests tunnel recovery only when the relay proves it is needed", () => {
    expect(
      managedTunnelStartupAction({
        wantsCliLink: true,
        registration: { status: "recovery_required", config },
      }),
    ).toEqual({ action: "request_recovery", config });
  });

  it("creates a desired CLI link only when no local managed link exists", () => {
    expect(
      managedTunnelStartupAction({
        wantsCliLink: true,
        registration: { status: "not_linked" },
      }),
    ).toEqual({ action: "reconcile_link" });
  });

  it.each(["ready", "unavailable"] as const)(
    "does not provision after a %s registration result",
    (status) => {
      expect(
        managedTunnelStartupAction({
          wantsCliLink: true,
          registration: { status },
        }),
      ).toEqual({ action: "none" });
    },
  );
});

describe("retryManagedTunnelRegistration", () => {
  it.effect("does not fall back or retry when registration is permanently rejected", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let fallbacks = 0;
      const error = yield* Effect.flip(
        retryManagedTunnelRegistration(
          Effect.suspend(() => {
            attempts += 1;
            return Effect.fail("not authorized");
          }),
          () => false,
          Effect.sync(() => {
            fallbacks += 1;
          }),
        ),
      );
      expect(error).toBe("not authorized");
      expect(attempts).toBe(1);
      expect(fallbacks).toBe(0);
    }),
  );

  it.effect("stops retrying after the retry window so startup can fall back", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const registration = Effect.suspend(() => {
        attempts += 1;
        return Effect.fail("relay unavailable" as const);
      });
      const fiber = yield* Effect.forkChild(
        Effect.flip(retryManagedTunnelRegistration(registration, () => true)),
        { startImmediately: true },
      );
      yield* TestClock.adjust("15 minutes");
      expect(yield* Fiber.join(fiber)).toBe("relay unavailable");
      // Capped at 30 seconds between attempts, ten minutes allows a bounded run.
      expect(attempts).toBeGreaterThan(5);
      expect(attempts).toBeLessThan(60);
    }),
  );

  it.effect("waits for successful registration before it activates the connector", () =>
    Effect.gen(function* () {
      const firstAttempt = yield* Deferred.make<void>();
      let attempts = 0;
      let activations = 0;
      let reconciliations = 0;
      const registration = Effect.suspend(() => {
        attempts += 1;
        if (attempts === 1) {
          return Deferred.succeed(firstAttempt, undefined).pipe(
            Effect.andThen(Effect.fail("relay unavailable" as const)),
          );
        }
        return Effect.succeed({ status: "ready" as const });
      });
      const startup = retryManagedTunnelRegistration(registration, () => true).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            const action = managedTunnelStartupAction({ wantsCliLink: true, registration: result });
            if (action.action === "reconcile_link") {
              reconciliations += 1;
            }
            activations += 1;
          }),
        ),
      );

      const fiber = yield* Effect.forkChild(startup, { startImmediately: true });
      yield* Deferred.await(firstAttempt);
      expect(attempts).toBe(1);
      expect(activations).toBe(0);

      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(fiber);

      expect(attempts).toBe(2);
      expect(activations).toBe(1);
      expect(reconciliations).toBe(0);
    }),
  );

  it.effect.each([
    { linkRefusal: "allowance_denied", slow: true },
    { linkRefusal: undefined, slow: true },
    { linkRefusal: "proof_rejected", slow: false },
  ])(
    "starts the stored connector at once and keeps asking after a kept-link refusal ($linkRefusal)",
    ({ linkRefusal, slow }) =>
      Effect.gen(function* () {
        let attempts = 0;
        let fallbacks = 0;
        const registration = Effect.suspend(() => {
          attempts += 1;
          return attempts < 3
            ? Effect.fail(relayRefusal(linkRefusal))
            : Effect.succeed({ status: "ready" as const });
        });
        const fiber = yield* Effect.forkChild(
          retryManagedTunnelRegistration(
            registration,
            () => true,
            Effect.sync(() => {
              fallbacks += 1;
            }),
          ),
          { startImmediately: true },
        );
        expect(fallbacks).toBe(1);
        expect(attempts).toBe(2);

        // A plan refusal, or one the relay doesn't explain, waits minutes; a rejected
        // proof keeps the normal backoff so a corrected clock reconnects quickly.
        yield* TestClock.adjust("1 minute");
        expect(attempts).toBe(slow ? 2 : 3);
        yield* TestClock.adjust("20 minutes");
        expect(attempts).toBe(3);
        expect(yield* Fiber.join(fiber)).toEqual({ status: "ready" });
        expect(fallbacks).toBe(1);
      }),
  );
});
