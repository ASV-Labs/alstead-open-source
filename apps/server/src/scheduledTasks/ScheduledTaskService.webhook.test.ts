// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";

import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ScheduledTaskId,
  ScheduledTaskUpsertInput,
  ScheduledTaskWebhookDeliveryId,
  SecretRequestError,
} from "@alstead/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as EffectScheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

type LaunchInput = ThreadLaunchService.ThreadLaunchInput;

const webhookTaskInput = (overrides: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:hook",
    title: "Review PRs",
    prompt: "Review this PR: {{body.pull_request.url}}",
    enabled: true,
    schedule: { type: "webhook" },
    projectId: "project-webhook",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

const pullRequestBody = new TextEncoder().encode(
  JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/45" } }),
);

const requestFor = (
  task: { readonly id: string; readonly webhook?: { readonly path: string } | undefined },
  overrides: Partial<ScheduledTaskService.WebhookTriggerRequest> = {},
): ScheduledTaskService.WebhookTriggerRequest => ({
  hookId: task.id,
  token: task.webhook?.path.split("/").at(-1) ?? "",
  method: "POST",
  path: `/api/hooks/${task.id}`,
  query: "",
  headers: { "content-type": "application/json" },
  body: pullRequestBody,
  bodyText: new TextDecoder().decode(pullRequestBody),
  ...overrides,
});

/**
 * Runs `body` against a service whose launches are pushed to `launches`;
 * `gate`, when given, holds each launch until the test releases it.
 */
const withService = <A, E>(
  body: (input: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly launches: Queue.Queue<LaunchInput>;
    /** Secrets the user entered for an agent, by ref; consuming one removes it. */
    readonly secretsByRef: Map<string, string>;
  }) => Effect.Effect<A, E, never>,
  options: { readonly gate?: Deferred.Deferred<void>; readonly relayHookBaseUrl?: string } = {},
) =>
  Effect.gen(function* () {
    const launches = yield* Queue.unbounded<LaunchInput>();
    const secretsByRef = new Map<string, string>();
    const layerDependencies = Layer.mergeAll(
      NodePlatformCrypto.layer,
      Scheduler.layer,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Queue.offer(launches, input).pipe(
            Effect.andThen(options.gate ? Deferred.await(options.gate) : Effect.void),
            Effect.as({ threadId: "thread-1", resumed: false } as never),
          ),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        waitForThread: ({ threadId, runId }) =>
          Effect.succeed({
            threadId,
            run: { id: runId ?? "run-webhook-1", status: "completed" },
            timedOut: false,
          } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({
        consume: ({ ref }) => {
          const value = secretsByRef.get(ref);
          secretsByRef.delete(ref);
          return value === undefined
            ? Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }))
            : Effect.succeed(value);
        },
      }),
      Layer.succeed(
        ScheduledTaskService.ScheduledTaskWebhookOrigin,
        Effect.succeed({ relayHookBaseUrl: options.relayHookBaseUrl ?? null }),
      ),
    );
    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* body({ service, launches, secretsByRef });
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("dispatches exactly the rendered prompt and logs the delivery", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      assert.equal(task.nextRunAt, null);
      assert.isDefined(task.webhook);
      assert.isTrue(task.webhook!.path.startsWith("/api/hooks/scheduled-task%3Ahook/"));
      // Not linked to Haven Connect in tests.
      assert.equal(task.webhook!.url, null);

      const result = yield* service.triggerWebhook(requestFor(task));
      assert.equal(result._tag, "accepted");
      const launched = yield* Queue.take(launches);
      const rendered = launched.initialMessage?.text ?? "";
      assert.include(rendered, "Review this PR: ");
      assert.include(rendered, "https://github.com/org/repo/pull/45");
      assert.match(
        rendered,
        /<<<UNTRUSTED_WEBHOOK_PAYLOAD_[0-9a-f]{16}>>>[\s\S]*https:\/\/github\.com\/org\/repo\/pull\/45[\s\S]*<<<END_UNTRUSTED_WEBHOOK_PAYLOAD_[0-9a-f]{16}>>>/,
      );
      assert.equal(
        launched.commandId,
        `scheduled-task:${task.id}:webhook:${result._tag === "accepted" ? result.deliveryId : ""}`,
      );

      const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.outcome, "accepted");
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: deliveries[0]!.id,
      });
      assert.equal(delivery.body, new TextDecoder().decode(pullRequestBody));
      assert.equal(delivery.renderedPrompt, launched.initialMessage?.text);
    }),
  ),
);

it("builds the relay hook URL from the managed tunnel's key, never the environment id", () => {
  const relayUrl = "https://relay.example.com/";
  assert.equal(
    ScheduledTaskService.relayHookBaseUrl({
      relayUrl,
      tunnelName: "t3coderelay-managedendpoint-dev-jordan-0123456789abcdef",
    }),
    "https://relay.example.com/v1/hooks/0123456789abcdef",
  );
  for (const tunnelName of [undefined, "t3coderelay-managedendpoint", "x-0123456789ABCDEF"]) {
    assert.isNull(ScheduledTaskService.relayHookBaseUrl({ relayUrl, tunnelName }));
  }
});

it.effect("gives webhook tasks a relay URL when the environment has a managed tunnel", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* webhookTaskInput());
        const token = task.webhook!.path.split("/").at(-1);
        assert.equal(
          task.webhook?.url,
          `https://relay.example.com/v1/hooks/0123456789abcdef/scheduled-task%3Ahook/${token}`,
        );
      }),
    { relayHookBaseUrl: "https://relay.example.com/v1/hooks/0123456789abcdef" },
  ),
);

it.effect("answers not found for a wrong token or unknown hook without logging", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const wrongToken = yield* service.triggerWebhook(requestFor(task, { token: "nope" }));
      assert.equal(wrongToken._tag, "not_found");
      const unknown = yield* service.triggerWebhook(requestFor(task, { hookId: "missing" }));
      assert.equal(unknown._tag, "not_found");
      assert.equal((yield* service.listWebhookDeliveries({ id: task.id })).deliveries.length, 0);
    }),
  ),
);

it.effect("rotating the token retires the old URL and saving keeps it", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const input = yield* webhookTaskInput();
      const { task } = yield* service.upsert(input);
      const saved = yield* service.upsert(yield* webhookTaskInput({ title: "Renamed" }));
      assert.equal(saved.task.webhook?.path, task.webhook?.path);

      const rotated = yield* service.rotateWebhookToken({ id: task.id });
      assert.notEqual(rotated.task.webhook?.path, task.webhook?.path);
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "not_found");
      assert.equal((yield* service.triggerWebhook(requestFor(rotated.task)))._tag, "accepted");
    }),
  ),
);

it.effect("checks the configured signature and keeps the secret write-only", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "X-Hub-Signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "s3cret",
            },
          },
        }),
      );
      assert.deepEqual(task.schedule, {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: null,
      });
      assert.isTrue(task.webhook?.hasSecret);

      const unsigned = yield* service.triggerWebhook(requestFor(task));
      assert.equal(unsigned._tag, "rejected_signature");

      const signature = `sha256=${NodeCrypto.createHmac("sha256", "s3cret").update(pullRequestBody).digest("hex")}`;
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        }),
      );
      assert.equal(signed._tag, "accepted");

      // Saving without a secret keeps the stored one.
      const resaved = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
          },
        }),
      );
      assert.isTrue(resaved.task.webhook?.hasSecret);

      const outcomes = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries.map(
        (delivery) => [delivery.outcome, delivery.signatureVerified],
      );
      assert.deepEqual(outcomes.toSorted(), [
        ["accepted", true],
        ["rejected_signature", false],
      ]);
    }),
  ),
);

it.effect("logs but does not run deliveries to a disabled task, and refuses run now", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "disabled");
      assert.equal(yield* Queue.size(launches), 0);
      const runNow = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(runNow.message, "Webhook tasks run when their URL receives a request.");
    }),
  ),
);

it.effect("queues a burst of deliveries instead of dropping them", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          const results = yield* Effect.forEach([1, 2, 3], () =>
            service.triggerWebhook(requestFor(task)),
          );
          assert.deepEqual(
            results.map((result) => result._tag),
            ["accepted", "accepted", "accepted"],
          );
          // Only the first is dispatching; the others wait their turn.
          yield* Queue.take(launches);
          yield* Deferred.succeed(gate, undefined);
          const rest = yield* Effect.all([Queue.take(launches), Queue.take(launches)]);
          assert.equal(new Set(rest.map((launch) => launch.commandId)).size, 2);
        }),
      { gate },
    );
  }),
);

it.effect("rate limits a hook past 60 deliveries a minute", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({ schedule: { type: "webhook", maxDeliveryAgeMinutes: 5 } }),
      );
      const stale = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 10 }));
      const results = yield* Effect.forEach(Array.from({ length: 61 }), () =>
        service.triggerWebhook(requestFor(task, { receivedAt: stale })),
      );
      assert.equal(results.at(-2)?._tag, "expired");
      assert.equal(results.at(-1)?._tag, "rate_limited");
      // Further rejections in the same window are counted, not logged.
      yield* Effect.forEach([1, 2, 3], () =>
        service.triggerWebhook(requestFor(task, { receivedAt: stale })),
      );
      const outcomes = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries.map(
        (delivery) => delivery.outcome,
      );
      assert.equal(outcomes.filter((outcome) => outcome === "rate_limited").length, 1);
    }),
  ),
);

it.effect("a save carrying a stale token cannot undo a rotation", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const rotated = yield* service.rotateWebhookToken({ id: task.id });
      // The editor was opened before the rotation and saves afterwards.
      const saved = yield* service.upsert(yield* webhookTaskInput({ title: "Edited" }));
      assert.equal(saved.task.webhook?.path, rotated.task.webhook?.path);
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "not_found");
    }),
  ),
);

it.effect("keeps the newest 50 deliveries when they share a timestamp", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      // Paused, so each request is logged without starting a run. The test
      // clock is frozen, so every delivery has the same received_at.
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      const ids = yield* Effect.forEach(Array.from({ length: 55 }), (_, index) =>
        service.triggerWebhook(requestFor(task, { query: `n=${index}` })).pipe(Effect.as(index)),
      );
      const { deliveries } = yield* service.listWebhookDeliveries({ id: task.id });
      assert.equal(deliveries.length, 50);
      const first = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: deliveries[0]!.id,
      });
      const last = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: deliveries.at(-1)!.id,
      });
      assert.equal(first.delivery.query, `n=${ids.at(-1)}`);
      assert.equal(last.delivery.query, "n=5");
    }),
  ),
);

it.effect("keeps credential headers and query values out of the delivery log", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      yield* service.triggerWebhook(
        requestFor(task, {
          query: "page=2&api_key=k",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sender-token",
            "x-webhook-key": "k",
            "x-github-event": "push",
          },
        }),
      );
      const [summary] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: summary!.id,
      });
      assert.equal(delivery.query, "page=2&api_key=[redacted]");
      assert.equal(delivery.headers.authorization, "[redacted]");
      assert.equal(delivery.headers["x-webhook-key"], "[redacted]");
      assert.equal(delivery.headers["x-github-event"], "push");
    }),
  ),
);

const queuedDeliveryCases = [
  {
    change: "paused",
    reason: "The task was paused before this delivery ran.",
    apply: (service: ScheduledTaskService.ScheduledTaskService["Service"], id: string) =>
      service.setEnabled({ id: id as never, enabled: false }),
  },
  {
    change: "switched to an interval trigger",
    reason: "The task's trigger changed before this delivery ran.",
    apply: (service: ScheduledTaskService.ScheduledTaskService["Service"]) =>
      webhookTaskInput({ schedule: { type: "interval", everyMs: 3_600_000 } }).pipe(
        Effect.flatMap(service.upsert),
      ),
  },
] as const;

it.effect.each(queuedDeliveryCases)(
  "a delivery queued behind a run does not start once the task is $change",
  ({ reason, apply }) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            const { task } = yield* service.upsert(yield* webhookTaskInput());
            yield* service.triggerWebhook(requestFor(task));
            const queued = yield* service.triggerWebhook(requestFor(task));
            yield* Queue.take(launches);
            yield* apply(service, task.id);
            yield* Deferred.succeed(gate, undefined);
            // The queued delivery is marked failed instead of launching.
            const deliveryId = queued._tag === "accepted" ? queued.deliveryId : undefined;
            let delivery = (yield* service.getWebhookDelivery({
              id: task.id,
              deliveryId: deliveryId!,
            })).delivery;
            while (delivery.outcome === "accepted") {
              yield* Effect.yieldNow;
              delivery = (yield* service.getWebhookDelivery({
                id: task.id,
                deliveryId: deliveryId!,
              })).delivery;
            }
            assert.equal(delivery.outcome, "dispatch_failed");
            assert.equal(delivery.error, reason);
            assert.equal(yield* Queue.size(launches), 0);
          }),
        { gate },
      );
    }),
);

it.effect("a save without a secret keeps a secret changed after it was read", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const signature = { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" };
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: { type: "webhook", signature: { ...signature, secret: "old" } },
        }),
      );
      yield* service.upsert(
        yield* webhookTaskInput({
          schedule: { type: "webhook", signature: { ...signature, secret: "new" } },
        }),
      );
      // A form opened before the change saves without sending a secret.
      yield* service.upsert(
        yield* webhookTaskInput({ title: "Edited", schedule: { type: "webhook", signature } }),
      );
      const sign = (secret: string) =>
        `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;
      const withSignature = (secret: string) =>
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": sign(secret) },
        });
      assert.equal(
        (yield* service.triggerWebhook(withSignature("old")))._tag,
        "rejected_signature",
      );
      assert.equal((yield* service.triggerWebhook(withSignature("new")))._tag, "accepted");
    }),
  ),
);

it.effect("caps deliveries waiting behind a stuck run", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          yield* service.triggerWebhook(requestFor(task));
          yield* Queue.take(launches);
          // The cap counts the running delivery too: 19 more wait, the next is refused.
          const waiting = yield* Effect.forEach(Array.from({ length: 20 }), () =>
            service.triggerWebhook(requestFor(task)),
          );
          assert.equal(waiting.filter((result) => result._tag === "accepted").length, 19);
          assert.equal(waiting.at(-1)?._tag, "rate_limited");
          // The refused request is not logged.
          const logged = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
          assert.equal(logged.length, 20);
          yield* Deferred.succeed(gate, undefined);
        }),
      { gate },
    );
  }),
);

it.effect("logs a body's first 64 KiB by bytes, not characters", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      // 30 000 three-byte characters: under 64 Ki characters, over 64 KiB.
      const text = "界".repeat(30_000);
      const body = new TextEncoder().encode(text);
      yield* service.triggerWebhook(requestFor(task, { body, bodyText: text }));
      const [summary] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: summary!.id,
      });
      assert.isTrue(delivery.bodyTruncated);
      assert.isAtMost(new TextEncoder().encode(delivery.body).byteLength, 64 * 1024 + 3);
    }),
  ),
);

it.effect("counts the prompt as the provider does, without surrounding whitespace", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ prompt: "{{body.text}}" }));
      // Over the limit as sent, within it once the padding is trimmed (leaving room for untrusted delimiter framing).
      const text = `{"text":"${" ".repeat(1_500)}${"x".repeat(119_000)}${"\\n".repeat(1_500)}"}`;
      const result = yield* service.triggerWebhook(
        requestFor(task, { body: new TextEncoder().encode(text), bodyText: text }),
      );
      assert.equal(result._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("does not start a run when the filled-in prompt is too long", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ prompt: "{{body}}" }));
      const text = "x".repeat(200_000);
      const body = new TextEncoder().encode(text);
      const result = yield* service.triggerWebhook(requestFor(task, { body, bodyText: text }));
      assert.equal(result._tag, "accepted");
      assert.equal(yield* Queue.size(launches), 0);
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: result._tag === "accepted" ? result.deliveryId : ("" as never),
      });
      assert.equal(delivery.outcome, "dispatch_failed");
      assert.equal(delivery.error, "The filled-in prompt is too long.");
      assert.equal(delivery.renderedPrompt?.length, 64 * 1024);
      // The queue slot was never taken: a normal delivery still runs.
      const ok = yield* service.triggerWebhook(requestFor(task));
      assert.equal(ok._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("a held request already delivered directly runs only once", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const direct = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1" }),
      );
      const replayed = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1", receivedAt: "2026-10-04T10:00:00.000Z" }),
      );
      assert.equal(direct._tag, "accepted");
      // Same delivery, answered the same way, but recorded as a duplicate.
      assert.deepEqual(replayed, { ...direct, outcome: "duplicate" } as typeof replayed);
      yield* Queue.take(launches);
      const logged = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      assert.equal(logged.length, 1);
    }),
  ),
);

it.effect("a held request whose sender hung up mid-request still runs", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      // The relay times out and the request fiber is interrupted. A small
      // operation budget makes the request yield often, so stepping the
      // interrupt one yield later each time lands it at every point in the
      // request (one takes about 40 yields), then the relay retries.
      for (let step = 0; step < 60; step++) {
        const request = requestFor(task, { relayDeliveryId: `hung-up-${step}` });
        const fiber = yield* service
          .triggerWebhook(request)
          .pipe(Effect.provideService(EffectScheduler.MaxOpsBeforeYield, 8), Effect.forkChild);
        for (let yields = 0; yields < step; yields++) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        const retried = yield* service.triggerWebhook(request);
        assert.equal(retried._tag, "accepted");
        const deliveryId = retried._tag === "accepted" ? retried.deliveryId : undefined;
        // Logged and run exactly once, whether or not the first attempt got through.
        yield* service.getWebhookDelivery({ id: task.id, deliveryId: deliveryId! });
        const launch = yield* Queue.take(launches);
        assert.include(launch.commandId, `hung-up-${step}`);
        // Keep each step in a fresh rate-limit window.
        yield* TestClock.adjust("61 seconds");
      }
      assert.equal(yield* Queue.size(launches), 0);
    }),
  ),
);

it.effect("a held request runs once even after the log has trimmed it", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const first = yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "kept" }));
      assert.equal(first._tag, "accepted");
      yield* Queue.take(launches);
      // Push the original row out of the 50-row delivery log.
      const paused = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      yield* Effect.forEach(Array.from({ length: 55 }), () =>
        service.triggerWebhook(requestFor(paused.task)),
      );
      yield* service.upsert(yield* webhookTaskInput());
      const replay = yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "kept" }));
      assert.equal(replay._tag, "accepted");
      assert.equal(yield* Queue.size(launches), 0);
    }),
  ),
);

it.effect("a rate-limited held request can run on a later pass", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({ schedule: { type: "webhook", maxDeliveryAgeMinutes: 5 } }),
      );
      const stale = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 10 }));
      // Spend the task's 60-a-minute budget without launching background runs.
      yield* Effect.forEach(Array.from({ length: 60 }), () =>
        service.triggerWebhook(requestFor(task, { receivedAt: stale })),
      );
      const limited = yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "later" }));
      assert.equal(limited._tag, "rate_limited");
      yield* TestClock.adjust("61 seconds");
      const retried = yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "later" }));
      assert.equal(retried._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("logs a held request at the time the relay received it", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      const receivedAt = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
      yield* service.triggerWebhook(requestFor(task, { relayDeliveryId: "relay-2", receivedAt }));
      const [delivery] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      assert.equal(delivery?.receivedAt, receivedAt);
    }),
  ),
);

it.effect("a receive time in the future counts as now", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({ schedule: { type: "webhook", maxDeliveryAgeMinutes: 30 } }),
      );
      const now = yield* DateTime.now;
      const result = yield* service.triggerWebhook(
        requestFor(task, {
          relayDeliveryId: "future",
          receivedAt: DateTime.formatIso(DateTime.add(now, { days: 365 })),
        }),
      );
      assert.equal(result._tag, "accepted");
      yield* Queue.take(launches);
      const [delivery] = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries;
      assert.equal(delivery?.receivedAt, DateTime.formatIso(now));
    }),
  ),
);

it.effect("skips a held request older than the task's max age", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({ schedule: { type: "webhook", maxDeliveryAgeMinutes: 30 } }),
      );
      const now = yield* DateTime.now;
      const old = DateTime.formatIso(DateTime.subtract(now, { minutes: 31 }));
      const fresh = DateTime.formatIso(DateTime.subtract(now, { minutes: 5 }));
      const tooOld = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "old", receivedAt: old }),
      );
      assert.equal(tooOld._tag, "expired");
      assert.equal(yield* Queue.size(launches), 0);
      const ok = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "fresh", receivedAt: fresh }),
      );
      assert.equal(ok._tag, "accepted");
      const outcomes = (yield* service.listWebhookDeliveries({ id: task.id })).deliveries.map(
        (delivery) => delivery.outcome,
      );
      assert.includeMembers(outcomes, ["expired", "accepted"]);
    }),
  ),
);

it.effect("runs a held request of any age when no max age is set", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const now = yield* DateTime.now;
      const result = yield* service.triggerWebhook(
        requestFor(task, {
          relayDeliveryId: "ancient",
          receivedAt: DateTime.formatIso(DateTime.subtract(now, { hours: 23 })),
        }),
      );
      assert.equal(result._tag, "accepted");
    }),
  ),
);

it.effect("deleting a task removes its delivery log", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      yield* service.triggerWebhook(requestFor(task));
      yield* service.delete({ id: task.id });
      assert.equal((yield* service.listWebhookDeliveries({ id: task.id })).deliveries.length, 0);
    }),
  ),
);

const githubSignature = (secret: string) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;

it.effect("a signature can take the user's secret by ref, which works only once", () =>
  withService(({ service, launches, secretsByRef }) =>
    Effect.gen(function* () {
      secretsByRef.set("secret-ref:00000000000000000000000000000001", "github-secret");
      const githubSchedule = (secretRef: string) => ({
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secretRef },
      });
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
        }),
      );
      assert.isTrue(task.webhook!.hasSecret);
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": githubSignature("github-secret"),
          },
        }),
      );
      assert.equal(signed._tag, "accepted");
      yield* Queue.take(launches);

      // The ref was consumed by that save.
      const reused = yield* service
        .upsert(
          yield* webhookTaskInput({
            id: "scheduled-task:other",
            schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
          }),
        )
        .pipe(Effect.flip);
      assert.include(reused.message, "already used");
    }),
  ),
);

it.effect("a retried save with an already used secretRef keeps the stored secret", () =>
  withService(({ service, launches, secretsByRef }) =>
    Effect.gen(function* () {
      secretsByRef.set("secret-ref:00000000000000000000000000000002", "github-secret");
      const save = webhookTaskInput({
        id: undefined,
        commandId: "command:mcp:schedule-task:release-hook",
        schedule: {
          type: "webhook",
          signature: {
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
            secretRef: "secret-ref:00000000000000000000000000000002",
          },
        },
      });
      const first = yield* service.upsert(yield* save);
      // The agent never saw the first result, so it sends the same call again,
      // this time with a plain secret alongside the used ref.
      const retried = yield* service.upsert(
        yield* webhookTaskInput({
          id: undefined,
          commandId: "command:mcp:schedule-task:release-hook",
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secretRef: "secret-ref:00000000000000000000000000000002",
              secret: "made-up-secret",
            },
          },
        }),
      );
      assert.equal(retried.task.id, first.task.id);
      const signed = yield* service.triggerWebhook(
        requestFor(retried.task, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": githubSignature("github-secret"),
          },
        }),
      );
      assert.equal(signed._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("a signature without any secret is refused", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const failure = yield* service
        .upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            },
          }),
        )
        .pipe(Effect.flip);
      assert.include(failure.message, "needs a signing secret");
    }),
  ),
);

const signatureFor = (secret: string) =>
  `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;

/** Count recorded by `t3_webhook_deliveries_total` for one outcome and source. */
const deliveriesCounted = (outcome: string, source: "relay" | "direct") =>
  Metric.snapshot.pipe(
    Effect.map((snapshots) => {
      const found = snapshots.find(
        (snapshot) =>
          snapshot.id === "t3_webhook_deliveries_total" &&
          snapshot.attributes?.outcome === outcome &&
          snapshot.attributes?.source === source,
      );
      return found?.type === "Counter" ? Number(found.state.count) : 0;
    }),
  );

it.effect("counts each handled request by what happened to it", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "github-secret",
            },
          },
        }),
      );
      const before = {
        accepted: yield* deliveriesCounted("accepted", "direct"),
        rejected: yield* deliveriesCounted("rejected_signature", "direct"),
        notFound: yield* deliveriesCounted("not_found", "direct"),
        relayAccepted: yield* deliveriesCounted("accepted", "relay"),
        duplicate: yield* deliveriesCounted("duplicate", "relay"),
      };
      const signed = {
        "content-type": "application/json",
        "x-hub-signature-256": signatureFor("github-secret"),
      };
      yield* service.triggerWebhook(requestFor(task, { headers: signed }));
      yield* Queue.take(launches);
      yield* service.triggerWebhook(requestFor(task));
      yield* service.triggerWebhook(requestFor(task, { token: "wrong" }));
      // A request the relay held, then the same request again.
      const relayed = requestFor(task, { headers: signed, relayDeliveryId: "relay-1" });
      yield* service.triggerWebhook(relayed);
      yield* Queue.take(launches);
      yield* service.triggerWebhook(relayed);

      assert.equal((yield* deliveriesCounted("accepted", "direct")) - before.accepted, 1);
      assert.equal((yield* deliveriesCounted("rejected_signature", "direct")) - before.rejected, 1);
      assert.equal((yield* deliveriesCounted("not_found", "direct")) - before.notFound, 1);
      assert.equal((yield* deliveriesCounted("accepted", "relay")) - before.relayAccepted, 1);
      assert.equal((yield* deliveriesCounted("duplicate", "relay")) - before.duplicate, 1);
    }),
  ),
);

it.effect(
  "persists accepted webhook dispatches durably in SQLite and replays them cleanly after a server restart",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const boot1LaunchStarted = yield* Deferred.make<void>();
      const boot1Gate = yield* Deferred.make<void>();
      let acceptedIds: ReadonlyArray<string> = [];
      let taskId = "" as never;

      // ---- Server Boot 1: accept 2 webhooks while launch is blocked, then shut down ----
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                Scheduler.layer,
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Deferred.succeed(boot1LaunchStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(boot1Gate)),
                      Effect.as({ threadId: "thread-boot-1", resumed: false } as never),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: ({ threadId, runId }) =>
                    Effect.succeed({
                      threadId,
                      run: { id: runId ?? "run-1", status: "completed" },
                      timedOut: false,
                    } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          taskId = task.id as never;
          const first = yield* service.triggerWebhook(
            requestFor(task, {
              body: new TextEncoder().encode(
                JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/101" } }),
              ),
              bodyText: JSON.stringify({
                pull_request: { url: "https://github.com/org/repo/pull/101" },
              }),
            }),
          );
          const second = yield* service.triggerWebhook(
            requestFor(task, {
              body: new TextEncoder().encode(
                JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/102" } }),
              ),
              bodyText: JSON.stringify({
                pull_request: { url: "https://github.com/org/repo/pull/102" },
              }),
            }),
          );
          assert.equal(first._tag, "accepted");
          assert.equal(second._tag, "accepted");
          acceptedIds = [
            first._tag === "accepted" ? first.deliveryId : "",
            second._tag === "accepted" ? second.deliveryId : "",
          ];
          // Wait until first delivery is mid-launch (blocked on boot1Gate), then close scope (simulated crash/restart).
          yield* Deferred.await(boot1LaunchStarted);
        }),
      );

      // Both undispatched deliveries must remain persisted in SQLite after shutdown,
      // and neither may have been falsely marked `dispatch_failed`.
      const pendingBeforeRestart = yield* sql<{ readonly delivery_id: string }>`
        SELECT delivery_id FROM scheduled_task_webhook_pending_dispatches ORDER BY rowid ASC
      `;
      assert.deepEqual(
        pendingBeforeRestart.map((row) => row.delivery_id),
        acceptedIds,
      );

      // ---- Server Boot 2: parked behind ServerActivation, replays both deliveries in FIFO order ----
      const activationGate = yield* Deferred.make<void>();
      const boot2Launches = yield* Queue.unbounded<LaunchInput>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                Scheduler.layer,
                Layer.succeed(ServerActivation, Deferred.await(activationGate)),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) =>
                    Queue.offer(boot2Launches, input).pipe(
                      Effect.as({ threadId: "thread-boot-2", resumed: false } as never),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: ({ threadId, runId }) =>
                    Effect.succeed({
                      threadId,
                      run: { id: runId ?? "run-2", status: "completed" },
                      timedOut: false,
                    } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          );
          yield* Effect.yieldNow;
          // Before ServerActivation opens, zero replays have fired.
          assert.equal(yield* Queue.size(boot2Launches), 0);

          yield* Deferred.succeed(activationGate, undefined);
          const replayed1 = yield* Queue.take(boot2Launches);
          const replayed2 = yield* Queue.take(boot2Launches);
          assert.equal(replayed1.commandId, `scheduled-task:${taskId}:webhook:${acceptedIds[0]}`);
          assert.include(replayed1.initialMessage?.text ?? "", "pull/101");
          assert.equal(replayed2.commandId, `scheduled-task:${taskId}:webhook:${acceptedIds[1]}`);
          assert.include(replayed2.initialMessage?.text ?? "", "pull/102");

          // Let the second runner flush deletion of its durable queue row.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const remaining = yield* sql<{ readonly delivery_id: string }>`
            SELECT delivery_id FROM scheduled_task_webhook_pending_dispatches
          `;
          assert.equal(remaining.length, 0);

          const service2 = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const deliveries = (yield* service2.listWebhookDeliveries({ id: taskId })).deliveries;
          assert.deepEqual(
            deliveries.map((d) => d.outcome),
            ["accepted", "accepted"],
          );
        }),
      );

      // ---- Server Boot 3: zero duplicate replays occur ----
      const boot3Launches = yield* Queue.unbounded<LaunchInput>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                Scheduler.layer,
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) =>
                    Queue.offer(boot3Launches, input).pipe(
                      Effect.as({ threadId: "thread-boot-3", resumed: false } as never),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: ({ threadId, runId }) =>
                    Effect.succeed({
                      threadId,
                      run: { id: runId ?? "run-3", status: "completed" },
                      timedOut: false,
                    } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal(yield* Queue.size(boot3Launches), 0);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "queues replayed pending webhook deliveries behind a reattached continuing run across restart without failing as overlap (MAJOR-5)",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const boot1WaitEntered = yield* Deferred.make<void>();
      const boot1HoldWait = yield* Deferred.make<void>();
      let taskId = "" as never;
      let secondDeliveryId = "";

      // ---- Server Boot 1: webhook #1 launches and stays running; webhook #2 is accepted & queued ----
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                Scheduler.layer,
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Effect.succeed({
                      threadId: "thread-recovered-1",
                      run: { id: "run-recovered-1" },
                      resumed: false,
                    } as never),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: () =>
                    Deferred.succeed(boot1WaitEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(boot1HoldWait)),
                      Effect.as({
                        threadId: "thread-recovered-1",
                        run: { id: "run-recovered-1", status: "completed" },
                        timedOut: false,
                      } as never),
                    ),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          );
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          taskId = task.id as never;

          const first = yield* service.triggerWebhook(
            requestFor(task, {
              body: new TextEncoder().encode(
                JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/201" } }),
              ),
              bodyText: JSON.stringify({
                pull_request: { url: "https://github.com/org/repo/pull/201" },
              }),
            }),
          );
          assert.equal(first._tag, "accepted");
          yield* Deferred.await(boot1WaitEntered);

          const second = yield* service.triggerWebhook(
            requestFor(task, {
              body: new TextEncoder().encode(
                JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/202" } }),
              ),
              bodyText: JSON.stringify({
                pull_request: { url: "https://github.com/org/repo/pull/202" },
              }),
            }),
          );
          assert.equal(second._tag, "accepted");
          secondDeliveryId = second._tag === "accepted" ? second.deliveryId : "";
          yield* Effect.yieldNow;
          // Close scope while webhook #1 is still running and webhook #2 is durably queued.
        }),
      );

      // Seed the still-running projection run so Boot 2 reattaches to run #1 instead of failing it.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
        ) VALUES (
          'run-recovered-1',
          'thread-recovered-1',
          1,
          'codex',
          'pt-webhook-1',
          'running',
          '2026-06-01T10:00:00.000Z',
          NULL,
          ${JSON.stringify({ id: "run-recovered-1", ordinal: 1, status: "running" })}
        )
      `;

      // ---- Server Boot 2: recovers run #1 (holding webhookPermit) then queues webhook #2 behind it ----
      const activationGate = yield* Deferred.make<void>();
      const recoveredWaitEntered = yield* Deferred.make<void>();
      const finishRecoveredRun = yield* Deferred.make<void>();
      const replayedLaunches = yield* Queue.unbounded<LaunchInput>();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                NodePlatformCrypto.layer,
                Scheduler.layer,
                Layer.succeed(ServerActivation, Deferred.await(activationGate)),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (input) =>
                    Queue.offer(replayedLaunches, input).pipe(
                      Effect.as({ threadId: "thread-replayed-2", resumed: false } as never),
                    ),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  waitForThread: ({ threadId, runId }) =>
                    threadId === "thread-recovered-1"
                      ? Deferred.succeed(recoveredWaitEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(finishRecoveredRun)),
                          Effect.as({
                            threadId,
                            run: { id: runId ?? "run-recovered-1", status: "completed" },
                            timedOut: false,
                          } as never),
                        )
                      : Effect.succeed({
                          threadId,
                          run: { id: runId ?? "run-replayed-2", status: "completed" },
                          timedOut: false,
                        } as never),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
              ),
            ),
          );

          yield* Deferred.succeed(activationGate, undefined);
          yield* Deferred.await(recoveredWaitEntered);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          // Pending webhook #2 MUST wait behind the held permit, NOT fail as overlap!
          assert.equal(yield* Queue.size(replayedLaunches), 0);
          const service = yield* ScheduledTaskService.ScheduledTaskService.pipe(
            Effect.provide(context),
          );
          const beforeFinishDeliveries = (yield* service.listWebhookDeliveries({ id: taskId }))
            .deliveries;
          assert.equal(
            beforeFinishDeliveries.find((d) => d.id === secondDeliveryId)?.outcome,
            "accepted",
          );

          // Complete recovered run #1 -> permit releases -> queued webhook #2 dispatches cleanly!
          yield* Deferred.succeed(finishRecoveredRun, undefined);
          const launched = yield* Queue.take(replayedLaunches);
          assert.equal(launched.commandId, `scheduled-task:${taskId}:webhook:${secondDeliveryId}`);
          assert.include(launched.initialMessage?.text ?? "", "pull/202");

          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const remaining = yield* sql<{ readonly delivery_id: string }>`
            SELECT delivery_id FROM scheduled_task_webhook_pending_dispatches
          `;
          assert.equal(remaining.length, 0);
          const afterDeliveries = (yield* service.listWebhookDeliveries({ id: taskId })).deliveries;
          assert.equal(afterDeliveries.find((d) => d.id === secondDeliveryId)?.outcome, "accepted");
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("does not let forged HMAC signatures exhaust the accepted webhook rate limit", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const secret = "hmac-dos-secret";
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret,
            },
          },
        }),
      );
      const forged = yield* Effect.forEach(Array.from({ length: 65 }), () =>
        service.triggerWebhook(
          requestFor(task, {
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": "sha256=deadbeef",
            },
          }),
        ),
      );
      assert.isTrue(forged.every((r) => r._tag === "rejected_signature"));

      const validSig = `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;
      const legit = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
        }),
      );
      assert.equal(legit._tag, "accepted");
    }),
  ),
);

it.effect("releases relay_delivery_id claim when a webhook task is disabled", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      const disabledResult = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-disabled-retry" }),
      );
      assert.equal(disabledResult._tag, "disabled");

      yield* service.upsert(yield* webhookTaskInput({ enabled: true }));
      const retried = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-disabled-retry" }),
      );
      assert.deepEqual(retried, {
        _tag: "accepted",
        deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:relay:relay-disabled-retry"),
        outcome: "accepted",
      });
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("enforces maxDeliveryAgeMinutes and replay deduplication on direct webhooks", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const secret = "direct-replay-secret";
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            maxDeliveryAgeMinutes: 5,
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret,
            },
          },
        }),
      );
      const validSig = `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const staleTs = String(Math.floor((nowMs - 10 * 60_000) / 1_000));
      const expired = yield* service.triggerWebhook(
        requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": validSig,
            "webhook-timestamp": staleTs,
          },
        }),
      );
      assert.equal(expired._tag, "expired");

      const first = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
        }),
      );
      assert.equal(first._tag, "accepted");
      if (first._tag === "accepted") assert.equal(first.outcome, "accepted");
      yield* Queue.take(launches);

      // Replaying the exact same signed direct delivery must be suppressed as duplicate.
      const replayed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": validSig },
        }),
      );
      assert.equal(replayed._tag, "accepted");
      if (replayed._tag === "accepted") assert.equal(replayed.outcome, "duplicate");
      assert.equal(yield* Queue.size(launches), 0);
    }),
  ),
);

it.effect("releases relay_delivery_id claim when HMAC signature verification fails", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const secret = "relay-bad-sig-secret";
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret,
            },
          },
        }),
      );
      const bad = yield* service.triggerWebhook(
        requestFor(task, {
          relayDeliveryId: "relay-bad-sig-1",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": "sha256=deadbeef",
          },
        }),
      );
      assert.equal(bad._tag, "rejected_signature");

      const validSig = `sha256=${NodeCrypto.createHmac("sha256", secret).update(pullRequestBody).digest("hex")}`;
      const retried = yield* service.triggerWebhook(
        requestFor(task, {
          relayDeliveryId: "relay-bad-sig-1",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": validSig,
          },
        }),
      );
      assert.deepEqual(retried, {
        _tag: "accepted",
        deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:relay:relay-bad-sig-1"),
        outcome: "accepted",
      });
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("does not let disabled webhook requests consume accepted rate-limit slots", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      const disabledResults = yield* Effect.forEach(Array.from({ length: 65 }), () =>
        service.triggerWebhook(requestFor(task)),
      );
      assert.isTrue(disabledResults.every((r) => r._tag === "disabled"));

      yield* service.upsert(yield* webhookTaskInput({ enabled: true }));
      const firstEnabled = yield* service.triggerWebhook(requestFor(task));
      assert.equal(firstEnabled._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);
