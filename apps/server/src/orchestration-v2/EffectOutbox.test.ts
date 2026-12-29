import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "reclaims an expired running lease in FIFO lane order without letting later effects jump ahead",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:outbox-lease-reclaim");
      const commandId = CommandId.make("command:outbox-lease-reclaim");

      yield* outbox.enqueue([
        {
          id: "effect:lane-1",
          commandId,
          threadId,
          request: { type: "terminal.cleanup" },
        },
        {
          id: "effect:lane-2",
          commandId,
          threadId,
          request: { type: "preview.cleanup" },
        },
      ]);

      const first = yield* outbox.claimNext({
        workerId: "worker-a",
        leaseDurationMs: 5_000,
      });
      assert.isTrue(Option.isSome(first));
      if (Option.isNone(first)) return;
      assert.equal(first.value.id, "effect:lane-1");
      assert.equal(first.value.attemptCount, 1);
      assert.equal(first.value.leaseOwner, "worker-a");

      // While worker-a holds a live lease, neither effect is claimable.
      yield* TestClock.adjust("4999 millis");
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "worker-b", leaseDurationMs: 5_000 })),
      );

      // Register a cancellation watcher for the stale worker so reclamation signals it.
      const staleSignal = yield* outbox.awaitCancellation("effect:lane-1").pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      // Once lease_expires_at <= now, effect:lane-1 is reclaimed BEFORE effect:lane-2.
      yield* TestClock.adjust("1 millis");
      const nextDue = yield* outbox.nextClaimableAt;
      assert.isTrue(Option.isSome(nextDue));

      const reclaimed = yield* outbox.claimNext({
        workerId: "worker-b",
        leaseDurationMs: 5_000,
      });
      assert.isTrue(Option.isSome(reclaimed));
      if (Option.isNone(reclaimed)) return;
      assert.equal(reclaimed.value.id, "effect:lane-1");
      assert.equal(reclaimed.value.attemptCount, 2);
      assert.equal(reclaimed.value.leaseOwner, "worker-b");

      // The previous in-process cancellation signal was triggered upon reclamation.
      yield* Fiber.join(staleSignal);

      // Stale worker-a can no longer settle or renew the reclaimed effect.
      assert.isFalse(yield* outbox.succeed({ effectId: "effect:lane-1", workerId: "worker-a" }));
      assert.isFalse(
        yield* outbox.renewLease({
          effectId: "effect:lane-1",
          workerId: "worker-a",
          leaseDurationMs: 5_000,
        }),
      );

      // Lane-2 remains blocked until worker-b finishes lane-1.
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "worker-c", leaseDurationMs: 5_000 })),
      );

      assert.isTrue(yield* outbox.succeed({ effectId: "effect:lane-1", workerId: "worker-b" }));

      const second = yield* outbox.claimNext({
        workerId: "worker-b",
        leaseDurationMs: 5_000,
      });
      assert.isTrue(Option.isSome(second));
      if (Option.isNone(second)) return;
      assert.equal(second.value.id, "effect:lane-2");
    }).pipe(Effect.provide(Layer.fresh(layerOutbox))),
);

it.effect("renewLease extends active ownership and prevents premature reclamation", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:outbox-lease-renew");

    yield* outbox.enqueue([
      {
        id: "effect:renew-1",
        commandId: CommandId.make("command:outbox-lease-renew"),
        threadId,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-lease-renew") },
      },
    ]);

    const claimed = yield* outbox.claimNext({
      workerId: "worker-owner",
      leaseDurationMs: 10_000,
    });
    assert.isTrue(Option.isSome(claimed));
    if (Option.isNone(claimed)) return;
    const initialExpiry = claimed.value.leaseExpiresAt;

    // Advance 6s, then renew for another 10s.
    yield* TestClock.adjust("6 seconds");
    const renewed = yield* outbox.renewLease({
      effectId: "effect:renew-1",
      workerId: "worker-owner",
      leaseDurationMs: 10_000,
    });
    assert.isTrue(renewed);

    const updated = yield* outbox.get("effect:renew-1");
    assert.isTrue(Option.isSome(updated));
    if (Option.isSome(updated)) {
      assert.isNotNull(updated.value.leaseExpiresAt);
      assert.isTrue(
        DateTime.toEpochMillis(DateTime.makeUnsafe(updated.value.leaseExpiresAt!)) >
          DateTime.toEpochMillis(DateTime.makeUnsafe(initialExpiry!)),
      );
    }

    // Past the original 10s expiry (total 11s), another worker still cannot reclaim it.
    yield* TestClock.adjust("5 seconds");
    assert.isTrue(
      Option.isNone(yield* outbox.claimNext({ workerId: "worker-other", leaseDurationMs: 10_000 })),
    );

    // Wrong owner cannot renew.
    assert.isFalse(
      yield* outbox.renewLease({
        effectId: "effect:renew-1",
        workerId: "worker-other",
        leaseDurationMs: 10_000,
      }),
    );

    // Once succeeded, renewLease returns false.
    assert.isTrue(yield* outbox.succeed({ effectId: "effect:renew-1", workerId: "worker-owner" }));
    assert.isFalse(
      yield* outbox.renewLease({
        effectId: "effect:renew-1",
        workerId: "worker-owner",
        leaseDurationMs: 10_000,
      }),
    );
  }).pipe(Effect.provide(Layer.fresh(layerOutbox))),
);

it.effect(
  "nextClaimableAt surfaces running lease_expires_at immediately and clearCancellation is owner-fenced",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:outbox-next-lease-expiry");

      yield* outbox.enqueue([
        {
          id: "effect:lease-wake",
          commandId: CommandId.make("command:outbox-next-lease-expiry"),
          threadId,
          request: { type: "terminal.cleanup" },
        },
      ]);

      const first = yield* outbox.claimNext({ workerId: "worker-a:1", leaseDurationMs: 4_000 });
      assert.isTrue(Option.isSome(first));
      if (Option.isNone(first)) return;

      // Even before expiry, nextClaimableAt returns lease_expires_at so daemon wakes right at expiry!
      const nextDue = yield* outbox.nextClaimableAt;
      assert.isTrue(Option.isSome(nextDue));
      if (Option.isSome(nextDue)) {
        assert.equal(DateTime.formatIso(nextDue.value), first.value.leaseExpiresAt);
      }

      // Expire and reclaim as worker-b:2.
      yield* TestClock.adjust("4 seconds");
      const reclaimed = yield* outbox.claimNext({
        workerId: "worker-b:2",
        leaseDurationMs: 10_000,
      });
      assert.isTrue(Option.isSome(reclaimed));

      // Stale worker-a:1 calling clearCancellation MUST NOT delete worker-b:2's live signal!
      yield* outbox.clearCancellation("effect:lease-wake", "worker-a:1");
      const workerBSignal = yield* outbox
        .awaitCancellation("effect:lease-wake", "worker-b:2")
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* outbox.signalCancellations(["effect:lease-wake"]);
      yield* Fiber.join(workerBSignal);
    }).pipe(Effect.provide(Layer.fresh(layerOutbox))),
);
