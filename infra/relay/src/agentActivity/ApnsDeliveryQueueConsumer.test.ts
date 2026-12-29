import type * as Cloudflare from "alchemy/Cloudflare";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import { ApnsDeliveryJobQueuePayloadInvalid } from "./apnsDeliveryJobs.ts";
import * as ApnsDeliveryQueueConsumer from "./ApnsDeliveryQueueConsumer.ts";

describe("APNs queue message isolation", () => {
  it.effect(
    "acks permanent verification errors, retries transient errors, and delivers remaining messages",
    () => {
      const outcomes = new Map<string, "ack" | "retry">();
      const processed: string[] = [];
      const message = (id: string, body: unknown): Cloudflare.Queues.Message<unknown> => ({
        id,
        body,
        timestamp: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
        attempts: 1,
        ack: () => {
          if (!outcomes.has(id)) outcomes.set(id, "ack");
        },
        retry: () => {
          if (!outcomes.has(id)) outcomes.set(id, "retry");
        },
      });
      const batch = [
        message("invalid", { kind: "bad" }),
        message("in-flight", { kind: "in-flight" }),
        message("healthy", { kind: "healthy" }),
      ];
      const layer = Layer.mock(ApnsDeliveries.ApnsDeliveries, {
        processSignedJob: (body: unknown) => {
          const kind = (body as { kind: string }).kind;
          processed.push(kind);
          if (kind === "bad") {
            return Effect.fail(
              new ApnsDeliveryJobQueuePayloadInvalid({
                receivedType: "object",
                cause: new Error("bad signature"),
              }),
            );
          }
          if (kind === "in-flight") {
            return Effect.fail(
              new ApnsDeliveries.ApnsDeliveryJobClaimInFlight({ sourceJobId: "job-1" }),
            );
          }
          return Effect.succeed({
            ok: true,
            deviceId: "device-1",
            kind: "push_notification" as const,
            apnsStatus: 200,
            apnsReason: null,
            apnsId: "apns-1",
          });
        },
      });

      return Effect.gen(function* () {
        yield* Stream.fromIterable(batch).pipe(
          Stream.runForEach(ApnsDeliveryQueueConsumer.processMessage),
        );
        // Simulate Alchemy acknowledging the batch after the stream completes.
        for (const item of batch) item.ack();
        expect(processed).toEqual(["bad", "in-flight", "healthy"]);
        expect([...outcomes]).toEqual([
          ["invalid", "ack"],
          ["in-flight", "retry"],
          ["healthy", "ack"],
        ]);
      }).pipe(Effect.provide(layer));
    },
  );
});
