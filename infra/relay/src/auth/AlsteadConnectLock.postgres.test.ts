import { describe, expect, it } from "@effect/vitest";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as AlsteadConnectAdmission from "./AlsteadConnectAdmission.ts";
import * as AlsteadConnectAllowance from "./AlsteadConnectAllowance.ts";

const databaseUrl = process.env.ALSTEAD_CONNECT_TEST_DATABASE_URL;

export function assertDisposablePostgresUrl(url: string): void {
  const parsed = new URL(url);
  if (
    parsed.hostname !== "127.0.0.1" &&
    parsed.hostname !== "localhost" &&
    parsed.hostname !== "::1"
  ) {
    throw new Error("refusing non-loopback Postgres URL");
  }
  if (!parsed.pathname.replace(/^\//u, "").endsWith("_test")) {
    throw new Error("database name must end with _test");
  }
}

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  cloudMintPrivateKey: Redacted.make("mint-private"),
  cloudMintPublicKey: "mint-public",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  alstead: {
    issuer: "https://auth.example.test",
    current: { kid: "current", rawPublicKey: new Uint8Array(32) },
    relayServiceKey: { kid: "relay", x: "unused", d: Redacted.make("unused") },
  },
  // Unspaced, so the sweep never waits on the test clock.
  alsteadSweep: { ...RelayConfiguration.DEFAULT_ALSTEAD_SWEEP_LIMITS, ownerSpacingMillis: 0 },
});

/** Stands in for Alstead's answer; the relay database holds relay state only. */
let allowance: 0 | 1 = 1;
const setAllowance = (value: 0 | 1) =>
  Effect.sync(() => {
    allowance = value;
  });

const schema = [
  "DROP TABLE IF EXISTS public.relay_environment_links",
  "DROP TABLE IF EXISTS public.relay_alstead_downgrade_pending",
  `CREATE TABLE public.relay_alstead_downgrade_pending (
    user_id varchar(191) PRIMARY KEY,
    first_zero_seen_at varchar(64) NOT NULL
  )`,
  `CREATE TABLE public.relay_environment_links (
    user_id text NOT NULL,
    environment_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    PRIMARY KEY (user_id, environment_id)
  )`,
];

/** An earlier pass already read this owner at 0, ten minutes before the test clock's start. */
const confirmEarlierZero = (client: PgClient.PgClient, ownerId: string) =>
  client.unsafe(
    "INSERT INTO public.relay_alstead_downgrade_pending (user_id, first_zero_seen_at) VALUES ($1, '1969-12-31T23:50:00.000Z')",
    [ownerId],
  );

/** Claims nothing and answers every release with `release`. */
const releaser = (
  release: (
    target: AlsteadConnectAdmission.AlsteadLinkTarget,
  ) => Effect.Effect<boolean, AlsteadConnectAdmission.AlsteadReleaseFailed>,
): AlsteadConnectAdmission.AlsteadLinkReleaser<null> => ({
  claim: () => Effect.succeed(null),
  release: (target) => release(target),
});

const runtime = () =>
  AlsteadConnectAdmission.layer.pipe(
    Layer.provide(RelayConfiguration.layer(config)),
    Layer.provide(
      Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
        read: () =>
          Effect.sync(() => ({ _tag: "Authoritative" as const, allowance, maxAgeSeconds: 60 })),
      }),
    ),
    Layer.provide(
      Layer.effect(
        RelayDb.RelayDb,
        Effect.map(
          PgClient.PgClient,
          (client) => ({ $client: client }) as RelayDb.RelayDb["Service"],
        ),
      ),
    ),
    Layer.provideMerge(
      PgClient.layer({ url: Redacted.make(databaseUrl ?? ""), maxConnections: 4 }),
    ),
  );

describe("disposable Postgres URL guard", () => {
  it("refuses a non-loopback URL before any schema statement", () => {
    expect(() =>
      assertDisposablePostgresUrl("postgresql://db.example.test/alstead_connect_lock_test"),
    ).toThrow("non-loopback");
  });

  it("refuses a loopback database whose name does not end in _test", () => {
    expect(() =>
      assertDisposablePostgresUrl("postgresql://127.0.0.1/alstead_connect_lock"),
    ).toThrow("_test");
  });
});

describe.skipIf(!databaseUrl)("Alstead Connect disposable Postgres", () => {
  it.effect("revokes the oldest counted link so a later admission can succeed", () =>
    Effect.gen(function* () {
      const client = yield* PgClient.PgClient;
      assertDisposablePostgresUrl(databaseUrl ?? "");
      for (const statement of schema) yield* client.unsafe(statement);
      yield* setAllowance(1);
      yield* client.unsafe(
        "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, $3)",
        ["owner", "only", "2026-10-19T01:00:00Z"],
      );
      yield* setAllowance(0);
      yield* confirmEarlierZero(client, "owner");
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const revoked = yield* admission.sweepOverLimit(releaser(() => Effect.succeed(true)));
      expect(revoked.revoked).toEqual([{ userId: "owner", environmentId: "only" }]);
      yield* setAllowance(1);
      yield* admission.withLinkAdmission(
        "owner",
        "replacement",
        client.unsafe(
          "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, now())",
          ["owner", "replacement"],
        ),
      );
      const after = yield* client.unsafe<{ readonly environment_id: string }>(
        "SELECT environment_id FROM public.relay_environment_links WHERE user_id = $1 AND revoked_at IS NULL",
        ["owner"],
      );
      expect(after.map((row) => row.environment_id)).toEqual(["replacement"]);
    }).pipe(Effect.provide(runtime())),
  );

  it.effect("waits for a second 0 a sweep interval later and forgets a 0 followed by 1", () =>
    Effect.gen(function* () {
      const client = yield* PgClient.PgClient;
      assertDisposablePostgresUrl(databaseUrl ?? "");
      for (const statement of schema) yield* client.unsafe(statement);
      yield* client.unsafe(
        "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, now())",
        ["owner", "only"],
      );
      const pendingRows = client.unsafe<{ readonly first_zero_seen_at: string }>(
        "SELECT first_zero_seen_at FROM public.relay_alstead_downgrade_pending WHERE user_id = 'owner'",
      );
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const sweep = admission.sweepOverLimit(releaser(() => Effect.succeed(true)));

      yield* setAllowance(0);
      expect(yield* sweep).toMatchObject({ revoked: [], pending: 1 });
      expect(yield* pendingRows).toEqual([{ first_zero_seen_at: "1970-01-01T00:00:00.000Z" }]);
      yield* TestClock.adjust("5 minutes");
      yield* setAllowance(1);
      expect(yield* sweep).toMatchObject({ revoked: [], pending: 0 });
      expect(yield* pendingRows).toEqual([]);

      yield* setAllowance(0);
      yield* sweep;
      expect(yield* pendingRows).toHaveLength(1);
      yield* TestClock.adjust("5 minutes");
      const confirmed = yield* sweep;
      expect(confirmed.revoked).toEqual([{ userId: "owner", environmentId: "only" }]);
      // No active link is left, so the first 0 is gone too.
      expect(yield* pendingRows).toEqual([]);
    }).pipe(Effect.provide(runtime())),
  );

  it.effect("lets only one of two concurrent admissions reserve the single allowance", () =>
    Effect.gen(function* () {
      const client = yield* PgClient.PgClient;
      assertDisposablePostgresUrl(databaseUrl ?? "");
      for (const statement of schema) yield* client.unsafe(statement);
      yield* setAllowance(1);
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const reserve = (environmentId: string) =>
        admission.withLinkAdmission(
          "owner",
          environmentId,
          client.unsafe(
            "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, now())",
            ["owner", environmentId],
          ),
        );
      const results = yield* Effect.forEach(
        ["env-a", "env-b"],
        (environmentId) => Effect.exit(reserve(environmentId)),
        { concurrency: 2 },
      );
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1);
      const active = yield* client.unsafe<{ readonly environment_id: string }>(
        "SELECT environment_id FROM public.relay_environment_links WHERE revoked_at IS NULL",
      );
      expect(active).toHaveLength(1);
    }).pipe(Effect.provide(runtime())),
  );

  it.effect(
    "leaves the counted row active on release false or failure, then revokes on retry",
    () =>
      Effect.gen(function* () {
        const client = yield* PgClient.PgClient;
        assertDisposablePostgresUrl(databaseUrl ?? "");
        for (const statement of schema) yield* client.unsafe(statement);
        yield* setAllowance(1);
        yield* client.unsafe(
          "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, now())",
          ["owner", "only"],
        );
        yield* setAllowance(0);
        yield* confirmEarlierZero(client, "owner");
        const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
        const declined = yield* admission.sweepOverLimit(releaser(() => Effect.succeed(false)));
        expect(declined.revoked).toEqual([]);
        expect(declined.retained).toEqual([{ userId: "owner", environmentId: "only" }]);
        const failed = yield* admission.sweepOverLimit(
          releaser(() => Effect.fail(new AlsteadConnectAdmission.AlsteadReleaseFailed())),
        );
        expect(failed.revoked).toEqual([]);
        expect(failed.retained).toEqual([{ userId: "owner", environmentId: "only" }]);
        const retried = yield* admission.sweepOverLimit(releaser(() => Effect.succeed(true)));
        expect(retried.revoked).toEqual([{ userId: "owner", environmentId: "only" }]);
      }).pipe(Effect.provide(runtime())),
  );

  it.effect("does not revoke a row that was relinked before the locked re-read", () =>
    Effect.gen(function* () {
      const client = yield* PgClient.PgClient;
      assertDisposablePostgresUrl(databaseUrl ?? "");
      for (const statement of schema) yield* client.unsafe(statement);
      yield* setAllowance(1);
      yield* client.unsafe(
        "INSERT INTO public.relay_environment_links (user_id, environment_id, created_at) VALUES ($1, $2, $3), ($1, $4, $5)",
        ["owner", "old", "2026-10-19T01:00:00Z", "kept", "2026-10-19T03:00:00Z"],
      );
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      // Released outside the owner lock, so a concurrent unlink can commit before the re-read.
      const result = yield* admission.sweepOverLimit(
        releaser((target) =>
          client
            .unsafe(
              "UPDATE public.relay_environment_links SET revoked_at = now() WHERE user_id = $1 AND environment_id = 'kept'",
              [target.userId],
            )
            .pipe(
              Effect.as(true),
              Effect.mapError(() => new AlsteadConnectAdmission.AlsteadReleaseFailed()),
            ),
        ),
      );
      expect(result.revoked).toEqual([]);
      const active = yield* client.unsafe<{ readonly environment_id: string }>(
        "SELECT environment_id FROM public.relay_environment_links WHERE revoked_at IS NULL ORDER BY environment_id",
      );
      expect(active.map((row) => row.environment_id)).toEqual(["old"]);
    }).pipe(Effect.provide(runtime())),
  );
});
