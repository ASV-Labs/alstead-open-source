import { expect, it } from "@effect/vitest";
import {
  InferenceServerId,
  type InferenceServerSnapshot,
  type ServerSettings,
} from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettingsService from "../serverSettings.ts";
import * as InferenceRouting from "./InferenceRouting.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

const rtx = InferenceServerId.make("rtx");
const spark = InferenceServerId.make("spark1");
const other = InferenceServerId.make("other");

const snapshotOf = (
  id: InferenceServerId,
  overrides: Partial<InferenceServerSnapshot> = {},
): InferenceServerSnapshot => ({
  id,
  displayName: id,
  baseUrl: `http://${id}.test/v1`,
  enabled: true,
  status: "ready",
  checkedAt: null,
  models: [{ id: "m", servedContextWindow: 8_000 }],
  apiProtocols: ["chat-completions"],
  ...overrides,
});

const routing = (
  snapshots: ReadonlyArray<InferenceServerSnapshot> = [snapshotOf(rtx), snapshotOf(spark)],
  servers: Partial<ServerSettings["inferenceServers"]> = {},
) =>
  InferenceRouting.layer.pipe(
    Layer.provide([
      ServerSettingsService.layerTest({
        inferenceServers: {
          [rtx]: { baseUrl: "http://rtx.test/v1", apiKey: "rtx-key", fallbackServerId: spark },
          [spark]: { baseUrl: "http://spark1.test/v1", apiKey: "spark-key" },
          [other]: { baseUrl: "http://other.test/v1" },
          ...servers,
        },
      }),
      Layer.mock(InferenceServerRegistry.InferenceServerRegistry)({
        current: Effect.succeed(snapshots),
      }),
    ]),
  );

const request: InferenceRouting.RouteRequest = {
  primary: rtx,
  pinned: {
    baseUrl: "http://rtx.test/v1",
    apiKey: "rtx-key",
    enabled: true,
    fallbackServerId: spark,
  },
  protocol: "chat-completions",
  model: "m",
  contextTokens: 1_000,
};

const planIds = (input: Partial<InferenceRouting.RouteRequest> = {}) =>
  InferenceRouting.InferenceRouting.pipe(
    Effect.flatMap((service) => service.plan({ ...request, ...input })),
    Effect.map((targets) => targets.map((target) => target.serverId)),
  );

it.effect("offers the fallback only with its own endpoint and key, after the primary", () =>
  Effect.gen(function* () {
    const service = yield* InferenceRouting.InferenceRouting;
    expect(yield* service.plan(request)).toEqual([
      {
        serverId: rtx,
        base: "http://rtx.test/v1",
        apiKey: "rtx-key",
        ready: true,
        fallbackFrom: null,
      },
      {
        serverId: spark,
        base: "http://spark1.test/v1",
        apiKey: "spark-key",
        ready: true,
        fallbackFrom: rtx,
      },
    ]);
  }).pipe(Effect.provide(routing())),
);

it.effect(
  "keeps a credential on its pinned endpoint and key after its server moves or is off",
  () =>
    Effect.gen(function* () {
      const service = yield* InferenceRouting.InferenceRouting;
      const [primary] = yield* service.plan(request);
      // The registry's unreachable status is about the moved URL, not the pinned one.
      expect(primary).toEqual({
        serverId: rtx,
        base: "http://rtx.test/v1",
        apiKey: "rtx-key",
        ready: true,
        fallbackFrom: null,
      });
    }).pipe(
      Effect.provide(
        routing([snapshotOf(rtx, { status: "unreachable" }), snapshotOf(spark)], {
          [rtx]: { baseUrl: "http://moved.test/v1", apiKey: "new-key", enabled: false },
        }),
      ),
    ),
);

it.effect.each([
  ["it is not ready", [snapshotOf(rtx), snapshotOf(spark, { status: "unreachable" })], {}],
  [
    "it does not serve the model",
    [snapshotOf(rtx), snapshotOf(spark, { models: [{ id: "x" }] })],
    {},
  ],
  [
    "it does not advertise the protocol",
    [snapshotOf(rtx), snapshotOf(spark, { apiProtocols: ["messages"] })],
    {},
  ],
  [
    "the prompt does not fit its context",
    [snapshotOf(rtx), snapshotOf(spark)],
    { contextTokens: 8_001 },
  ],
] as const)("leaves out the fallback when %s", ([, snapshots, input]) =>
  planIds(input).pipe(
    Effect.map((ids) => expect(ids).toEqual([rtx])),
    Effect.provide(routing(snapshots)),
  ),
);

it.effect("allows a fallback whose context window is unknown", () =>
  planIds({ contextTokens: 1_000_000 }).pipe(
    Effect.map((ids) => expect(ids).toEqual([rtx, spark])),
    Effect.provide(routing([snapshotOf(rtx), snapshotOf(spark, { models: [{ id: "m" }] })])),
  ),
);

it.effect("pins a previous response to its issuer and never to a server outside the pair", () =>
  Effect.gen(function* () {
    const service = yield* InferenceRouting.InferenceRouting;
    yield* service.rememberResponse("resp_spark", spark);
    yield* service.rememberResponse("resp_other", other);
    expect(yield* planIds({ previousResponseId: "resp_spark" })).toEqual([spark]);
    expect(yield* planIds({ previousResponseId: "resp_unknown" })).toEqual([rtx]);
    expect(yield* planIds({ previousResponseId: "resp_other" })).toEqual([rtx]);
  }).pipe(Effect.provide(routing())),
);

it.effect("refuses a previous response whose issuer is unavailable", () =>
  Effect.gen(function* () {
    const service = yield* InferenceRouting.InferenceRouting;
    yield* service.rememberResponse("resp_spark", spark);
    const error = yield* planIds({ previousResponseId: "resp_spark" }).pipe(Effect.flip);
    expect(error.reason).toBe("affinity_unavailable");
    expect(error.message).toContain("spark1");
  }).pipe(Effect.provide(routing([snapshotOf(rtx), snapshotOf(spark, { status: "error" })]))),
);

it("fails over only on connection-phase errors", () => {
  const wrapped = (code: string) => ({ reason: { cause: { cause: { code } } } });
  expect(InferenceRouting.isPreDispatchFailure(wrapped("ECONNREFUSED"))).toBe(true);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("ENOTFOUND"))).toBe(true);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("EAI_AGAIN"))).toBe(true);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("EAI_NONAME"))).toBe(true);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("EAI_FAIL"))).toBe(true);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("ECONNRESET"))).toBe(false);
  expect(InferenceRouting.isPreDispatchFailure(wrapped("UND_ERR_HEADERS_TIMEOUT"))).toBe(false);
  expect(InferenceRouting.isPreDispatchFailure(new Error("socket hang up"))).toBe(false);
});

it("classifies transient transport errors, HTTP failover statuses, and OOM 500 error bodies", () => {
  const wrapped = (code: string) => ({ cause: { code } });
  expect(InferenceRouting.isTransientTransportFailure(wrapped("ETIMEDOUT"))).toBe(true);
  expect(InferenceRouting.isTransientTransportFailure(wrapped("UND_ERR_CONNECT_TIMEOUT"))).toBe(
    true,
  );
  expect(InferenceRouting.isTransientTransportFailure(wrapped("ECONNRESET"))).toBe(true);
  expect(InferenceRouting.isTransientTransportFailure(wrapped("EPIPE"))).toBe(true);
  expect(InferenceRouting.isConnectTimeoutFailure(wrapped("UND_ERR_CONNECT_TIMEOUT"))).toBe(true);
  expect(InferenceRouting.isConnectTimeoutFailure(wrapped("ECONNRESET"))).toBe(false);

  expect(InferenceRouting.isTransientFailoverStatus(429)).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(502)).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(503)).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(504)).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(400)).toBe(false);
  expect(
    InferenceRouting.isTransientFailoverStatus(
      500,
      '{"error":"model requires more system memory (48.2 GiB) than available (32.0 GiB)"}',
    ),
  ).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(500, "CUDA out of memory")).toBe(true);
  expect(InferenceRouting.isTransientFailoverStatus(500, "Metal buffer allocation failed")).toBe(
    true,
  );
  expect(InferenceRouting.isTransientFailoverStatus(500, "invalid jinja template")).toBe(false);
  expect(
    InferenceRouting.isTransientFailoverStatus(
      500,
      '{"error":{"code":"usage_limit_exhausted","message":"Monthly quota exceeded"}}',
    ),
  ).toBe(true);
  expect(InferenceRouting.isUsageLimitErrorBody("rate_limit_exceeded")).toBe(true);
  expect(InferenceRouting.isUsageLimitErrorBody("normal syntax error")).toBe(false);
  expect(InferenceRouting.classifyFailoverReason({ status: 429 })).toBe("usage_limit");
  expect(
    InferenceRouting.classifyFailoverReason({
      status: 500,
      errorBody: "usage_limit_exhausted",
    }),
  ).toBe("usage_limit");
  expect(
    InferenceRouting.classifyFailoverReason({
      status: 500,
      errorBody: "CUDA out of memory",
    }),
  ).toBe("oom");
  expect(InferenceRouting.classifyFailoverReason({ status: 503 })).toBe("upstream_unavailable");
  expect(
    InferenceRouting.classifyFailoverReason({
      error: wrapped("ECONNREFUSED"),
    }),
  ).toBe("connect_error");
});

it("trips per-server circuit breaker deterministically and recovers via single half-open probe after cooldown", () => {
  let virtualNow = 10_000;
  const breaker = InferenceRouting.createInferenceCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 30_000,
    nowMs: () => virtualNow,
  });

  const key = InferenceRouting.serverCircuitKey(rtx);
  expect(breaker.canAttempt(key)).toEqual({ allowed: true, state: "closed", halfOpenProbe: false });
  breaker.recordFailure(key, "transport");
  breaker.recordFailure(key, "transient_http");
  expect(breaker.getState(key).state).toBe("closed");

  // 3rd failure opens the circuit
  breaker.recordFailure(key, "transport");
  expect(breaker.getState(key).state).toBe("open");
  expect(breaker.canAttempt(key)).toEqual({ allowed: false, state: "open", halfOpenProbe: false });

  // Advance just before cooldown -> still open
  virtualNow += 29_999;
  expect(breaker.canAttempt(key).allowed).toBe(false);

  // At cooldown -> half-open allows exactly ONE probe; concurrent second caller is blocked
  virtualNow += 1;
  expect(breaker.canAttempt(key)).toEqual({
    allowed: true,
    state: "half-open",
    halfOpenProbe: true,
  });
  expect(breaker.canAttempt(key)).toEqual({
    allowed: false,
    state: "half-open",
    halfOpenProbe: false,
  });

  // Failed probe immediately re-opens circuit for another cooldown
  breaker.recordFailure(key, "transient_http");
  expect(breaker.getState(key).state).toBe("open");
  expect(breaker.canAttempt(key).allowed).toBe(false);

  // After second cooldown, successful probe closes circuit
  virtualNow += 30_000;
  expect(breaker.canAttempt(key).halfOpenProbe).toBe(true);
  breaker.recordSuccess(key);
  expect(breaker.getState(key)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
});

it.effect(
  "routes around an open primary circuit and isolates OOM circuits per (server, model)",
  () =>
    Effect.gen(function* () {
      const service = yield* InferenceRouting.InferenceRouting;
      // Trip OOM circuit specifically for model "m" on rtx
      for (let i = 0; i < InferenceRouting.DEFAULT_CIRCUIT_FAILURE_THRESHOLD; i += 1) {
        yield* service.recordFailure!(rtx, "oom", "m");
      }
      expect((yield* service.circuitState!(rtx, "m")).state).toBe("open");
      // Server-level circuit and other models remain closed
      expect((yield* service.circuitState!(rtx)).state).toBe("closed");
      expect((yield* service.circuitState!(rtx, "small")).state).toBe("closed");

      // Planning for "m" marks primary not-ready so gateway skips straight to spark1
      const duringCooldown = yield* service.plan(request);
      expect(duringCooldown[0]).toMatchObject({ serverId: rtx, ready: false });
      expect(duringCooldown[1]).toMatchObject({ serverId: spark, ready: true });

      // After cooldown expires via TestClock, primary transitions to half-open probe (ready: true)
      yield* TestClock.adjust(InferenceRouting.DEFAULT_CIRCUIT_COOLDOWN_MS);
      const afterCooldown = yield* service.plan(request);
      expect(afterCooldown[0]).toMatchObject({ serverId: rtx, ready: true });

      yield* service.recordSuccess!(rtx, "m");
      expect((yield* service.circuitState!(rtx, "m")).state).toBe("closed");
    }).pipe(Effect.provide(routing())),
);

it.effect(
  "never deadlocks half-open fallback on repeated plan(), releases probe lease on abort, and trips OOM immediately on crash #1",
  () =>
    Effect.gen(function* () {
      const service = yield* InferenceRouting.InferenceRouting;

      // 1. OOM immediately opens the (server, model) circuit on crash #1
      yield* service.recordFailure!(spark, "oom", "m");
      expect((yield* service.circuitState!(spark, "m")).state).toBe("open");
      expect((yield* service.circuitState!(rtx, "m")).state).toBe("closed");

      // Advance past cooldown so spark enters half-open window
      yield* TestClock.adjust(InferenceRouting.DEFAULT_CIRCUIT_COOLDOWN_MS);

      // 2. Repeated read-only plan() calls while primary succeeds MUST NOT claim spark's probeInFlight
      for (let i = 0; i < 5; i += 1) {
        const planned = yield* service.plan(request);
        expect(planned[0]).toMatchObject({ serverId: rtx, ready: true });
        expect(planned[1]).toMatchObject({ serverId: spark, ready: true });
      }

      // 3. Acquiring a half-open probe lease inside a Scope blocks concurrent probes, and closing
      //    the Scope (e.g. client abort / REVOKED / admission failure) releases probeInFlight cleanly
      const abortedLease = yield* Effect.scoped(
        Effect.gen(function* () {
          const first = yield* service.acquireProbeLease!(spark, "m");
          const concurrent = yield* service.acquireProbeLease!(spark, "m");
          return { first, concurrent };
        }),
      );
      expect(abortedLease.first).toBe(true);
      expect(abortedLease.concurrent).toBe(false);

      // After the aborted scope closes without recordSuccess/recordFailure, the next caller CAN probe!
      const nextAllowed = yield* Effect.scoped(service.acquireProbeLease!(spark, "m"));
      expect(nextAllowed).toBe(true);
    }).pipe(Effect.provide(routing())),
);

it("bounds circuit breaker entries with LRU eviction and expires stuck probes via probeTimeoutMs", () => {
  let virtualNow = 5_000;
  const breaker = InferenceRouting.createInferenceCircuitBreaker({
    failureThreshold: 1,
    cooldownMs: 10_000,
    probeTimeoutMs: 5_000,
    maxEntries: 3,
    nowMs: () => virtualNow,
  });

  // Insert 4 distinct keys -> oldest key is evicted, map stays capped at maxEntries=3
  breaker.recordFailure("server:a", "transport");
  breaker.recordFailure("server:b", "transport");
  breaker.recordFailure("server:c", "transport");
  breaker.recordFailure("server:d", "transport");
  expect(breaker.size()).toBe(3);
  expect(breaker.getState("server:a").state).toBe("closed");
  expect(breaker.getState("server:d").state).toBe("open");

  // Stuck probeInFlight automatically self-heals after probeTimeoutMs
  virtualNow += 10_000;
  expect(breaker.claimProbe("server:d").allowed).toBe(true);
  expect(breaker.claimProbe("server:d").allowed).toBe(false);
  virtualNow += 5_000;
  expect(breaker.isAllowed("server:d").allowed).toBe(true);
  expect(breaker.claimProbe("server:d").allowed).toBe(true);
});

it.effect(
  "ranks local capacity candidates preferring resident fit, low queue depth, and open circuits excluded",
  () =>
    Effect.gen(function* () {
      const service = yield* InferenceRouting.InferenceRouting;
      // Trip OOM on rtx for model "big-model"
      yield* service.recordFailure!(rtx, "oom", "big-model");
      const ranked = yield* service.rankCapacityCandidates!({
        memory: {
          totalGb: 64,
          usedGb: 20,
          availableGb: 44,
          unifiedMemory: true,
          pressure: "normal",
        },
        loadedModels: [
          {
            serverId: spark,
            modelId: "big-model",
            sizeBytes: 12 * 1024 ** 3,
          },
        ],
        preferredModelId: "big-model",
      });
      expect(ranked).toHaveLength(1);
      expect(ranked[0]?.serverId).toBe(spark);
      expect(ranked[0]?.alreadyResident).toBe(true);
      expect(ranked[0]?.verdict.fit).toBe(true);
    }).pipe(
      Effect.provide(
        routing([
          snapshotOf(rtx, {
            models: [{ id: "big-model", sizeBytes: 12 * 1024 ** 3, servedContextWindow: 8192 }],
          }),
          snapshotOf(spark, {
            models: [{ id: "big-model", sizeBytes: 12 * 1024 ** 3, servedContextWindow: 8192 }],
          }),
        ]),
      ),
    ),
);
