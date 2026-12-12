import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as AlsteadConnectAdmission from "./AlsteadConnectAdmission.ts";
import * as AlsteadConnectAllowance from "./AlsteadConnectAllowance.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: null,
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  cloudMintPrivateKey: Redacted.make("mint-private"),
  cloudMintPublicKey: "mint-public",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
  alstead: {
    issuer: "https://auth.example.test",
    current: { kid: "current", rawPublicKey: new Uint8Array(32) },
    relayServiceKey: { kid: "relay", x: "unused", d: Redacted.make("unused") },
  },
  // Unspaced and unbounded, so tests that are not about pacing need no clock.
  alsteadSweep: {
    ...RelayConfiguration.DEFAULT_ALSTEAD_SWEEP_LIMITS,
    ownerSpacingMillis: 0,
    budgetMillis: Number.MAX_SAFE_INTEGER,
  },
});

interface LinkRow {
  readonly user_id: string;
  readonly environment_id: string;
  readonly created_at: string;
  revoked: boolean;
}

/** The relay's own tables, in memory: links and owners waiting for a confirming 0. */
interface Store {
  readonly rows: LinkRow[];
  /** user_id to first_zero_seen_at. */
  readonly pending: Map<string, string>;
  /** Open transactions; the owner lock is only ever taken inside one. */
  depth: number;
}

const store = (rows: LinkRow[], pending: Record<string, string> = {}): Store => ({
  rows,
  pending: new Map(Object.entries(pending)),
  depth: 0,
});

/** Ten minutes before the test clock's start: a first 0 that a pass at time 0 confirms. */
const LONG_AGO = "1969-12-31T23:50:00.000Z";

/** Answers the relay's own SQL against an in-memory link table. */
function fakeDb(state: Store) {
  const active = () => state.rows.filter((row) => !row.revoked);
  return {
    $client: {
      unsafe: (sql: string, params?: ReadonlyArray<unknown>) =>
        Effect.sync(() => {
          if (sql.includes("connect_allowance")) throw new Error("relay must not query Alstead");
          if (sql.includes("pg_advisory_xact_lock")) {
            if (state.depth === 0) throw new Error("owner lock taken outside a transaction");
            return [];
          }
          if (sql === AlsteadConnectAdmission.PENDING_SELECT_SQL) {
            return [...state.pending].map(([user_id, first_zero_seen_at]) => ({
              user_id,
              first_zero_seen_at,
            }));
          }
          if (sql === AlsteadConnectAdmission.PENDING_MARK_SQL) {
            const [owner, seenAt] = params as [string, string];
            if (!state.pending.has(owner)) state.pending.set(owner, seenAt);
            return [];
          }
          if (sql === AlsteadConnectAdmission.PENDING_CLEAR_SQL) {
            state.pending.delete(params?.[0] as string);
            return [];
          }
          if (sql === AlsteadConnectAdmission.PENDING_PRUNE_SQL) {
            const linked = new Set(active().map((row) => row.user_id));
            for (const owner of state.pending.keys()) {
              if (!linked.has(owner)) state.pending.delete(owner);
            }
            return [];
          }
          if (sql === AlsteadConnectAdmission.ACTIVE_LINKS_SQL) {
            return active().filter((row) => row.user_id === params?.[0]);
          }
          if (sql === AlsteadConnectAdmission.REVOKE_LINK_SQL) {
            const row = active().find(
              (candidate) =>
                candidate.user_id === params?.[0] && candidate.environment_id === params?.[1],
            );
            if (!row) return [];
            row.revoked = true;
            return [{ environment_id: row.environment_id }];
          }
          return active();
        }),
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.sync(() => {
          state.depth += 1;
        }).pipe(
          Effect.andThen(effect),
          Effect.ensuring(
            Effect.sync(() => {
              state.depth -= 1;
            }),
          ),
        ),
    },
  } as unknown as RelayDb.RelayDb["Service"];
}

type Answers = Record<string, AlsteadConnectAllowance.ConnectAllowanceAnswer>;

const authoritative = (allowance: 0 | 1): AlsteadConnectAllowance.ConnectAllowanceAnswer => ({
  _tag: "Authoritative",
  allowance,
  maxAgeSeconds: 60,
});
const unavailable: AlsteadConnectAllowance.ConnectAllowanceAnswer = {
  _tag: "Unavailable",
  reason: "timeout",
};

function layerWith(
  state: Store,
  allowances: Layer.Layer<AlsteadConnectAllowance.AlsteadConnectAllowance>,
  settings: RelayConfiguration.RelayConfiguration["Service"] = config,
) {
  return AlsteadConnectAdmission.layer.pipe(
    Layer.provide(RelayConfiguration.layer(settings)),
    Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb(state))),
    Layer.provide(allowances),
  );
}

function layerFor(
  state: Store,
  answers: Answers,
  settings: RelayConfiguration.RelayConfiguration["Service"] = config,
) {
  return layerWith(
    state,
    Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
      read: (ownerId) => Effect.succeed(answers[ownerId] ?? unavailable),
    }),
    settings,
  );
}

const withSweep = (
  limits: Partial<RelayConfiguration.AlsteadSweepLimits>,
): RelayConfiguration.RelayConfiguration["Service"] => ({
  ...config,
  alsteadSweep: { ...config.alsteadSweep!, ...limits },
});

/**
 * `releasing` owners at allowance 0, whose first 0 an earlier pass already saw, and `keeping`
 * owners at 1, one link each.
 */
function fleet(releasing: number, keeping: number) {
  const rows: LinkRow[] = [];
  const answers: Answers = {};
  const pending: Record<string, string> = {};
  for (let index = 0; index < releasing + keeping; index += 1) {
    const owner = `owner-${index}`;
    rows.push(link(owner, `env-${index}`, "2026-10-19T01:00:00Z"));
    answers[owner] = authoritative(index < releasing ? 0 : 1);
    if (index < releasing) pending[owner] = LONG_AGO;
  }
  return { state: store(rows, pending), answers };
}

/** Claims and releases every target, recording the order; the delete reports the tunnel gone. */
const releaseAll = (
  released: string[],
  gone = true,
): AlsteadConnectAdmission.AlsteadLinkReleaser<string> => ({
  claim: (target) => Effect.succeed(target.environmentId),
  release: (_target, claim) =>
    Effect.sync(() => {
      released.push(claim);
      return gone;
    }),
});

const sweepWith = <C>(releaser: AlsteadConnectAdmission.AlsteadLinkReleaser<C>) =>
  AlsteadConnectAdmission.AlsteadConnectAdmission.pipe(
    Effect.flatMap((admission) => admission.sweepOverLimit(releaser)),
  );

const link = (user_id: string, environment_id: string, created_at: string): LinkRow => ({
  user_id,
  environment_id,
  created_at,
  revoked: false,
});

describe("Alstead Connect admission", () => {
  it.effect("denies a new link when the allowance is 0", () =>
    Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const error = yield* Effect.flip(
        admission.withLinkAdmission("owner-free", "env-new", Effect.void),
      );
      expect(error).toMatchObject({ _tag: "AlsteadConnectDenied", reason: "allowance" });
    }).pipe(Effect.provide(layerFor(store([]), { "owner-free": authoritative(0) }))),
  );

  it.effect("denies a new link, connect or recovery when Alstead gives no answer", () => {
    let ran = false;
    return Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const error = yield* Effect.flip(
        admission.withLinkAdmission(
          "owner-personal",
          "env-new",
          Effect.sync(() => {
            ran = true;
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "AlsteadConnectDenied",
        reason: "allowance_unavailable",
      });
      expect(ran).toBe(false);
    }).pipe(Effect.provide(layerFor(store([]), {})));
  });

  it.effect("admits one link when the allowance is 1 and no other link is held", () =>
    Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      yield* admission.withLinkAdmission("owner-personal", "env-new", Effect.void);
    }).pipe(Effect.provide(layerFor(store([]), { "owner-personal": authoritative(1) }))),
  );

  it.effect("denies a second computer but re-admits the one already linked", () =>
    Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      yield* admission.withLinkAdmission("owner", "env-held", Effect.void);
      const error = yield* Effect.flip(
        admission.withLinkAdmission("owner", "env-two", Effect.void),
      );
      expect(error).toMatchObject({ reason: "allowance" });
    }).pipe(
      Effect.provide(
        layerFor(store([link("owner", "env-held", "2026-10-19T01:00:00Z")]), {
          owner: authoritative(1),
        }),
      ),
    ),
  );

  it.effect("lists the oldest link over the limit and skips an owner without an answer", () =>
    Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const released = yield* admission.linksOverLimit();
      expect(released).toEqual([{ userId: "owner-personal", environmentId: "old" }]);
    }).pipe(
      Effect.provide(
        layerFor(
          store([
            link("owner-personal", "old", "2026-10-19T01:00:00Z"),
            link("owner-personal", "new", "2026-10-19T03:00:00Z"),
            link("owner-broken", "kept", "2026-10-19T01:00:00Z"),
          ]),
          { "owner-personal": authoritative(1) },
        ),
      ),
    ),
  );
});

describe("Alstead downgrade sweep", () => {
  it.effect("releases nothing when Alstead gives no authoritative answer", () => {
    const state = store([link("owner", "only", "2026-10-19T01:00:00Z")], { owner: LONG_AGO });
    const released: string[] = [];
    return Effect.gen(function* () {
      const result = yield* sweepWith(releaseAll(released));
      expect(result).toEqual({
        revoked: [],
        retained: [],
        unreached: 0,
        pending: 0,
        breakerTripped: false,
      });
      expect(released).toEqual([]);
      expect(state.rows[0]?.revoked).toBe(false);
      // No answer is not an answer of 1: the first 0 is kept.
      expect(state.pending.get("owner")).toBe(LONG_AGO);
    }).pipe(Effect.provide(layerFor(state, { owner: unavailable })));
  });

  it.effect("tears down only on a live answer, never a cached 0", () => {
    const state = store([link("upgraded", "kept", "2026-10-19T01:00:00Z")], {
      upgraded: LONG_AGO,
    });
    const asked: Array<boolean> = [];
    const released: string[] = [];
    // The cache still holds a 0 from before the upgrade; Alstead now says 1.
    const allowances = Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
      read: (_ownerId, options) =>
        Effect.sync(() => {
          asked.push(options?.bypassCache === true);
          return options?.bypassCache === true ? authoritative(1) : authoritative(0);
        }),
    });
    return Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      expect(yield* admission.linksOverLimit()).toEqual([]);
      const result = yield* admission.sweepOverLimit(releaseAll(released));
      expect(result).toMatchObject({ revoked: [], retained: [] });
      expect(released).toEqual([]);
      expect(state.rows[0]?.revoked).toBe(false);
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every(Boolean)).toBe(true);
    }).pipe(Effect.provide(layerWith(state, allowances)));
  });

  it.effect("releases and revokes only on a confirmed authoritative 0", () => {
    const state = store(
      [
        link("downgraded", "gone", "2026-10-19T01:00:00Z"),
        link("personal", "kept", "2026-10-19T01:00:00Z"),
        link("flaky", "untouched", "2026-10-19T01:00:00Z"),
      ],
      { downgraded: LONG_AGO, flaky: LONG_AGO },
    );
    const released: string[] = [];
    return Effect.gen(function* () {
      const result = yield* sweepWith(releaseAll(released));
      expect(result.revoked).toEqual([{ userId: "downgraded", environmentId: "gone" }]);
      expect(released).toEqual(["gone"]);
      expect(state.rows.map((row) => row.revoked)).toEqual([true, false, false]);
      // The released owner has no links left, so its first 0 is forgotten.
      expect([...state.pending.keys()]).toEqual(["flaky"]);
    }).pipe(
      Effect.provide(
        layerFor(state, {
          downgraded: authoritative(0),
          personal: authoritative(1),
          flaky: { _tag: "Unavailable", reason: "status", status: 503 },
        }),
      ),
    );
  });
});

describe("Alstead downgrade sweep two-pass confirmation", () => {
  it.effect("releases an owner only on a second 0 a sweep interval after the first", () => {
    const state = store([link("lapsed", "laptop", "2026-10-19T01:00:00Z")]);
    const released: string[] = [];
    return Effect.gen(function* () {
      const first = yield* sweepWith(releaseAll(released));
      expect(first).toMatchObject({ revoked: [], pending: 1 });
      expect(state.pending.get("lapsed")).toBe("1970-01-01T00:00:00.000Z");

      // A second read in the same window (a retried or overlapping pass) does not confirm.
      yield* TestClock.adjust("1 minute");
      expect(yield* sweepWith(releaseAll(released))).toMatchObject({ revoked: [], pending: 1 });
      expect(state.pending.get("lapsed")).toBe("1970-01-01T00:00:00.000Z");

      // The next five-minute pass, started a little early, does.
      yield* TestClock.adjust("225 seconds");
      const confirmed = yield* sweepWith(releaseAll(released));
      expect(confirmed.revoked).toEqual([{ userId: "lapsed", environmentId: "laptop" }]);
      expect(released).toEqual(["laptop"]);
      expect(state.pending.size).toBe(0);
    }).pipe(Effect.provide(layerFor(state, { lapsed: authoritative(0) })));
  });

  it.effect("forgets the first 0 when a later answer is 1 or more", () => {
    const state = store([link("owner", "mac", "2026-10-19T01:00:00Z")]);
    const answers: Answers = { owner: authoritative(0) };
    const released: string[] = [];
    return Effect.gen(function* () {
      yield* sweepWith(releaseAll(released));
      expect(state.pending.has("owner")).toBe(true);

      yield* TestClock.adjust("5 minutes");
      answers.owner = authoritative(1);
      yield* sweepWith(releaseAll(released));
      expect(state.pending.has("owner")).toBe(false);

      // A 0 after the 1 starts over: one more pass before anything is released.
      yield* TestClock.adjust("5 minutes");
      answers.owner = authoritative(0);
      expect(yield* sweepWith(releaseAll(released))).toMatchObject({ revoked: [], pending: 1 });
      yield* TestClock.adjust("5 minutes");
      expect((yield* sweepWith(releaseAll(released))).revoked).toHaveLength(1);
      expect(released).toEqual(["mac"]);
    }).pipe(Effect.provide(layerFor(state, answers)));
  });

  it.effect("forgets the first 0 of an owner with no active links", () => {
    const state = store([link("owner", "mac", "2026-10-19T01:00:00Z")]);
    const released: string[] = [];
    return Effect.gen(function* () {
      yield* sweepWith(releaseAll(released));
      expect(state.pending.has("owner")).toBe(true);
      // The owner unlinks the computer before the confirming pass.
      state.rows[0]!.revoked = true;
      yield* sweepWith(releaseAll(released));
      expect(state.pending.size).toBe(0);
      expect(released).toEqual([]);
    }).pipe(Effect.provide(layerFor(state, { owner: authoritative(0) })));
  });

  it.effect("re-asks Alstead live before releasing and keeps the owner on a changed answer", () => {
    const state = store([link("upgrading", "mac", "2026-10-19T01:00:00Z")], {
      upgrading: LONG_AGO,
    });
    const released: string[] = [];
    const asked: boolean[] = [];
    // The pass reads 0; by the time it gets to the release, the owner has upgraded.
    const answers = [authoritative(0), authoritative(1)];
    const allowances = Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
      read: (_ownerId, options) =>
        Effect.sync(() => {
          asked.push(options?.bypassCache === true);
          return answers.shift() ?? unavailable;
        }),
    });
    return Effect.gen(function* () {
      const result = yield* sweepWith(releaseAll(released));
      expect(asked).toEqual([true, true]);
      expect(result).toMatchObject({ revoked: [], retained: [] });
      expect(released).toEqual([]);
      expect(state.rows[0]?.revoked).toBe(false);
      expect(state.pending.size).toBe(0);
    }).pipe(Effect.provide(layerWith(state, allowances)));
  });

  it.effect("keeps the owner when the live re-check gets no answer", () => {
    const state = store([link("owner", "mac", "2026-10-19T01:00:00Z")], { owner: LONG_AGO });
    const released: string[] = [];
    const answers = [authoritative(0), unavailable];
    const allowances = Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
      read: () => Effect.sync(() => answers.shift() ?? unavailable),
    });
    return Effect.gen(function* () {
      expect((yield* sweepWith(releaseAll(released))).revoked).toEqual([]);
      expect(released).toEqual([]);
      expect(state.pending.get("owner")).toBe(LONG_AGO);
    }).pipe(Effect.provide(layerWith(state, allowances)));
  });
});

describe("Alstead downgrade sweep release", () => {
  it.effect("claims under the owner lock and calls Cloudflare after letting go of it", () => {
    const state = store([link("owner", "mac", "2026-10-19T01:00:00Z")], { owner: LONG_AGO });
    const seen: string[] = [];
    const releaser: AlsteadConnectAdmission.AlsteadLinkReleaser<number> = {
      claim: () =>
        Effect.sync(() => {
          seen.push(`claim in transaction: ${state.depth > 0}`);
          return 7;
        }),
      release: (_target, generation) =>
        Effect.sync(() => {
          seen.push(`release generation ${generation} in transaction: ${state.depth > 0}`);
          return true;
        }),
    };
    return Effect.gen(function* () {
      const result = yield* sweepWith(releaser);
      expect(seen).toEqual([
        "claim in transaction: true",
        "release generation 7 in transaction: false",
      ]);
      expect(result.revoked).toEqual([{ userId: "owner", environmentId: "mac" }]);
    }).pipe(Effect.provide(layerFor(state, { owner: authoritative(0) })));
  });

  it.effect("keeps the row active when the claim is outbid or the release fails", () => {
    const outbid = store([link("outbid", "mac", "2026-10-19T01:00:00Z")], { outbid: LONG_AGO });
    const failing = store([link("failing", "pc", "2026-10-19T01:00:00Z")], { failing: LONG_AGO });
    const failingClaim = store([link("claim", "box", "2026-10-19T01:00:00Z")], {
      claim: LONG_AGO,
    });
    const released: string[] = [];
    return Effect.gen(function* () {
      const relinked = yield* sweepWith(releaseAll(released, false)).pipe(
        Effect.provide(layerFor(outbid, { outbid: authoritative(0) })),
      );
      expect(relinked).toMatchObject({
        revoked: [],
        retained: [{ userId: "outbid", environmentId: "mac" }],
      });
      expect(outbid.rows[0]?.revoked).toBe(false);

      const failed = yield* sweepWith({
        claim: () => Effect.succeed(null),
        release: () => Effect.fail(new AlsteadConnectAdmission.AlsteadReleaseFailed()),
      }).pipe(Effect.provide(layerFor(failing, { failing: authoritative(0) })));
      expect(failed.retained).toEqual([{ userId: "failing", environmentId: "pc" }]);
      expect(failing.rows[0]?.revoked).toBe(false);

      const unclaimed = yield* sweepWith({
        claim: () => Effect.fail(new AlsteadConnectAdmission.AlsteadReleaseFailed()),
        release: () => Effect.die("released without a claim"),
      }).pipe(Effect.provide(layerFor(failingClaim, { claim: authoritative(0) })));
      expect(unclaimed.retained).toEqual([{ userId: "claim", environmentId: "box" }]);
      expect(failingClaim.rows[0]?.revoked).toBe(false);
    });
  });

  it.effect("releases the oldest link over an allowance of 1 in the pass that reads it", () => {
    const state = store([
      link("personal", "old", "2026-10-19T01:00:00Z"),
      link("personal", "new", "2026-10-19T03:00:00Z"),
    ]);
    const released: string[] = [];
    return Effect.gen(function* () {
      const result = yield* sweepWith(releaseAll(released));
      expect(result.revoked).toEqual([{ userId: "personal", environmentId: "old" }]);
      expect(state.pending.size).toBe(0);
    }).pipe(Effect.provide(layerFor(state, { personal: authoritative(1) })));
  });
});

describe("Alstead downgrade sweep circuit breaker", () => {
  it.effect("releases up to the owner limit, then releases nothing past it and logs once", () => {
    const messages: unknown[] = [];
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === "Error") messages.push(message);
    });
    const atLimit = fleet(5, 95);
    const overLimit = fleet(6, 94);
    const releasedAtLimit: string[] = [];
    const releasedOverLimit: string[] = [];
    return Effect.gen(function* () {
      const ok = yield* sweepWith(releaseAll(releasedAtLimit)).pipe(
        Effect.provide(layerFor(atLimit.state, atLimit.answers)),
      );
      expect(ok.breakerTripped).toBe(false);
      expect(ok.revoked).toHaveLength(5);
      expect(releasedAtLimit.toSorted()).toEqual(["env-0", "env-1", "env-2", "env-3", "env-4"]);
      expect(messages).toEqual([]);

      const tripped = yield* sweepWith(releaseAll(releasedOverLimit)).pipe(
        Effect.provide(layerFor(overLimit.state, overLimit.answers)),
      );
      expect(tripped).toEqual({
        revoked: [],
        retained: [],
        unreached: 0,
        pending: 0,
        breakerTripped: true,
      });
      expect(releasedOverLimit).toEqual([]);
      expect(overLimit.state.rows.some((row) => row.revoked)).toBe(false);
      expect(messages).toEqual([
        [
          "Alstead downgrade sweep tripped its circuit breaker and released nothing",
          expect.objectContaining({
            "relay.alstead.sweep.breaker_tripped": true,
            "relay.alstead.sweep.answered": 100,
            "relay.alstead.sweep.releasing_owners": 6,
          }),
        ],
      ]);
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect("applies the fraction only from the minimum number of answered owners", () => {
    const released: string[] = [];
    const sweep = (fleetOf: ReturnType<typeof fleet>) =>
      sweepWith(releaseAll(released)).pipe(
        Effect.provide(layerFor(fleetOf.state, fleetOf.answers)),
      );
    return Effect.gen(function* () {
      // A small fleet: two simultaneous lapses out of five are ordinary downgrades.
      expect((yield* sweep(fleet(2, 3))).revoked).toHaveLength(2);
      // Every owner of a tiny fleet lapsing at once is still within the absolute cap.
      expect((yield* sweep(fleet(5, 0))).revoked).toHaveLength(5);
      expect((yield* sweep(fleet(6, 0))).breakerTripped).toBe(true);
      // From 20 answered owners up the fraction applies: 2 of 20 is 10%.
      expect((yield* sweep(fleet(2, 18))).revoked).toHaveLength(2);
      // 5 of 20 is 25%: nothing released, though 5 is within the absolute cap.
      const overFraction = fleet(5, 15);
      expect((yield* sweep(overFraction)).breakerTripped).toBe(true);
      expect(overFraction.state.rows.some((row) => row.revoked)).toBe(false);
    });
  });

  it("reads its thresholds against both sides", () => {
    const limits = RelayConfiguration.DEFAULT_ALSTEAD_SWEEP_LIMITS;
    const tripped = (releasing: number, answered: number) =>
      AlsteadConnectAdmission.sweepBreakerTripped({ releasing, answered }, limits);
    expect(tripped(5, 1000)).toBe(false);
    expect(tripped(6, 1000)).toBe(true);
    // Below 20 answered owners only the absolute cap applies.
    expect(tripped(2, 2)).toBe(false);
    expect(tripped(5, 19)).toBe(false);
    expect(tripped(6, 19)).toBe(true);
    expect(tripped(4, 20)).toBe(false);
    expect(tripped(5, 20)).toBe(true);
    expect(tripped(1, 1)).toBe(false);
    expect(
      AlsteadConnectAdmission.sweepBreakerTripped(
        { releasing: 3, answered: 10 },
        { ...limits, fractionMinOwners: 0 },
      ),
    ).toBe(true);
  });
});

describe("Alstead downgrade sweep pacing", () => {
  it.effect("spaces allowance calls and skips, never releases, owners past the budget", () => {
    const { state, answers } = fleet(8, 0);
    const asked: number[] = [];
    const released: string[] = [];
    const timed = Layer.succeed(AlsteadConnectAllowance.AlsteadConnectAllowance, {
      read: (ownerId) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            asked.push(now);
            return answers[ownerId] ?? unavailable;
          }),
        ),
    });
    return Effect.gen(function* () {
      const admission = yield* AlsteadConnectAdmission.AlsteadConnectAdmission;
      const fiber = yield* Effect.forkChild(admission.sweepOverLimit(releaseAll(released)));
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(fiber);
      // Survey calls at 0, 250, 500 and 750 ms; the 1000 ms slot is past the budget. Each of the
      // four owners is then asked once more, still spaced, right before its release.
      expect(asked).toEqual([0, 250, 500, 750, 1250, 1500, 1750, 2000]);
      expect(result.revoked).toHaveLength(4);
      expect(result.unreached).toBe(4);
      expect(released).toHaveLength(4);
      expect(state.rows.filter((row) => !row.revoked)).toHaveLength(4);
    }).pipe(
      Effect.provide(
        layerWith(
          state,
          timed,
          withSweep({
            ownerSpacingMillis: 250,
            budgetMillis: 1000,
            maxReleasedOwners: 100,
            maxReleasedFraction: 1,
          }),
        ),
      ),
    );
  });
});
