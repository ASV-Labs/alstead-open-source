import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as AlsteadConnectAllowance from "./AlsteadConnectAllowance.ts";
import {
  linksToRelease,
  type ConnectAllowance,
  type ConnectLinkRow,
} from "./AlsteadConnectAllowance.ts";

export const ADVISORY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))";
export const ACTIVE_LINKS_SQL =
  "SELECT environment_id, created_at FROM public.relay_environment_links WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE";
const ALL_ACTIVE_LINKS_SQL =
  "SELECT user_id, environment_id, created_at FROM public.relay_environment_links WHERE revoked_at IS NULL";
export const REVOKE_LINK_SQL =
  "UPDATE public.relay_environment_links SET revoked_at = now(), updated_at = now() WHERE user_id = $1 AND environment_id = $2 AND revoked_at IS NULL RETURNING environment_id";
export const PENDING_SELECT_SQL =
  "SELECT user_id, first_zero_seen_at FROM public.relay_alstead_downgrade_pending";
export const PENDING_MARK_SQL =
  "INSERT INTO public.relay_alstead_downgrade_pending (user_id, first_zero_seen_at) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING";
export const PENDING_CLEAR_SQL =
  "DELETE FROM public.relay_alstead_downgrade_pending WHERE user_id = $1";
/** Forgets owners with no active link left: released, unlinked, or never relinked. */
export const PENDING_PRUNE_SQL =
  "DELETE FROM public.relay_alstead_downgrade_pending AS pending WHERE NOT EXISTS (SELECT 1 FROM public.relay_environment_links AS link WHERE link.user_id = pending.user_id AND link.revoked_at IS NULL)";

/** The cron runs the sweep every five minutes. */
export const SWEEP_INTERVAL_MILLIS = 5 * 60_000;
/**
 * Two passes count as a sweep interval apart when their starts are at least this far apart: one
 * interval, less what a cron trigger may start late or early.
 */
export const SWEEP_CONFIRM_GAP_MILLIS = SWEEP_INTERVAL_MILLIS - 30_000;

export class AlsteadConnectDenied extends Schema.TaggedError<AlsteadConnectDenied>()(
  "AlsteadConnectDenied",
  {
    ownerId: Schema.String,
    /**
     * `allowance_unavailable`: Alstead gave no authoritative answer. `query_failed`: the relay's own
     * database could not take the owner's lock or count their links. Both are transient: nothing new
     * is admitted, and clients are told to retry rather than that they are refused.
     */
    reason: Schema.Literals(["allowance", "allowance_unavailable", "query_failed"]),
  },
) {}

export class AlsteadReleaseFailed extends Schema.TaggedError<AlsteadReleaseFailed>()(
  "AlsteadReleaseFailed",
  {},
) {}

export interface AlsteadLinkTarget {
  readonly userId: string;
  readonly environmentId: string;
}

/**
 * How the sweep tears a link's tunnel down. `claim` runs under the owner's lock, inside its
 * transaction, and must only touch the relay database (claim the allocation generation). `release`
 * runs after the lock is let go and may call Cloudflare; it resolves true only when the tunnel is
 * gone, and false when the claim was outbid by a provision or relink.
 */
export interface AlsteadLinkReleaser<C> {
  readonly claim: (target: AlsteadLinkTarget) => Effect.Effect<C, AlsteadReleaseFailed>;
  readonly release: (
    target: AlsteadLinkTarget,
    claim: C,
  ) => Effect.Effect<boolean, AlsteadReleaseFailed>;
}

export interface AlsteadSweepResult {
  readonly revoked: ReadonlyArray<AlsteadLinkTarget>;
  readonly retained: ReadonlyArray<AlsteadLinkTarget>;
  /** Owners the pass ran out of time for. They keep their links until a later pass. */
  readonly unreached: number;
  /** Owners read at 0 that wait for a later pass to confirm it before anything is released. */
  readonly pending: number;
  /** True when the circuit breaker stopped the pass; nothing was released. */
  readonly breakerTripped: boolean;
}

const EMPTY_SWEEP: AlsteadSweepResult = {
  revoked: [],
  retained: [],
  unreached: 0,
  pending: 0,
  breakerTripped: false,
};

/**
 * Whether one pass would release too many owners to trust: more than `maxReleasedOwners`, or,
 * once Alstead answered for at least `fractionMinOwners` owners, more than `maxReleasedFraction`
 * of them (from two owners up). Below `fractionMinOwners` two ordinary lapses would already be a
 * large fraction, so only the absolute cap applies. One owner losing links is a downgrade, never a
 * fleet-wide event.
 */
export function sweepBreakerTripped(
  input: { readonly releasing: number; readonly answered: number },
  limits: RelayConfiguration.AlsteadSweepLimits,
): boolean {
  if (input.releasing > limits.maxReleasedOwners) return true;
  if (input.answered < limits.fractionMinOwners) return false;
  return input.releasing > 1 && input.releasing > limits.maxReleasedFraction * input.answered;
}

export class AlsteadConnectAdmission extends Context.Service<
  AlsteadConnectAdmission,
  {
    readonly checkLinkAdmission?: (
      ownerId: string,
      environmentId: string,
    ) => Effect.Effect<void, AlsteadConnectDenied>;
    readonly withLinkAdmission: <A, E, R>(
      ownerId: string,
      environmentId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | AlsteadConnectDenied | import("effect/sql/SqlError").SqlError, R>;
    readonly linksOverLimit: () => Effect.Effect<readonly AlsteadLinkTarget[], never>;
    readonly sweepOverLimit: <C>(
      releaser: AlsteadLinkReleaser<C>,
    ) => Effect.Effect<AlsteadSweepResult, never>;
  }
>()("t3code-relay/auth/AlsteadConnectAdmission") {}

function createdAtText(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

interface LinkRow {
  readonly environment_id: string;
  readonly created_at: string;
}

/**
 * Allowance calls go out before the owner's transaction opens, so a slow Alstead never holds a
 * relay connection or the owner lock. Only an authoritative answer counts. Anything that releases
 * or revokes passes `bypassCache`, so teardown follows a live answer, never a cached one.
 */
function authoritativeAllowance(
  allowance: AlsteadConnectAllowance.AlsteadConnectAllowance["Service"],
  ownerId: string,
  options?: AlsteadConnectAllowance.AllowanceReadOptions,
) {
  return allowance
    .read(ownerId, options)
    .pipe(Effect.map((answer) => (answer._tag === "Authoritative" ? answer.allowance : null)));
}

/** Every active link, grouped by owner. A failed read is an empty table: nothing to release. */
function activeLinksByOwner(db: RelayDb.RelayDb["Service"]) {
  return db.$client.unsafe<LinkRow & { readonly user_id: string }>(ALL_ACTIVE_LINKS_SQL).pipe(
    Effect.orElseSucceed(() => []),
    Effect.map((rows) => {
      const grouped = new Map<string, ConnectLinkRow[]>();
      for (const row of rows) {
        const current = grouped.get(row.user_id) ?? [];
        current.push({
          environmentId: row.environment_id,
          createdAt: createdAtText(row.created_at),
        });
        grouped.set(row.user_id, current);
      }
      return grouped;
    }),
  );
}

function listOverLimit(
  db: RelayDb.RelayDb["Service"],
  config: RelayConfiguration.RelayConfiguration["Service"],
  allowances: AlsteadConnectAllowance.AlsteadConnectAllowance["Service"],
): Effect.Effect<readonly AlsteadLinkTarget[], never> {
  if (!config.alstead) return Effect.succeed([] as const);
  return Effect.gen(function* () {
    const grouped = yield* activeLinksByOwner(db);
    const released: AlsteadLinkTarget[] = [];
    for (const [ownerId, links] of grouped) {
      const allowance = yield* authoritativeAllowance(allowances, ownerId, { bypassCache: true });
      if (allowance === null) continue;
      for (const link of linksToRelease(links, allowance)) {
        released.push({ userId: ownerId, environmentId: link.environmentId });
      }
    }
    return released;
  }).pipe(Effect.orElseSucceed(() => [] as const));
}

function lockedTargets(
  db: RelayDb.RelayDb["Service"],
  ownerId: string,
  allowance: ConnectAllowance,
) {
  return db.$client.unsafe<LinkRow>(ACTIVE_LINKS_SQL, [ownerId]).pipe(
    Effect.orElseSucceed(() => []),
    Effect.map((rows) =>
      linksToRelease(
        rows.map((row) => ({
          environmentId: row.environment_id,
          createdAt: createdAtText(row.created_at),
        })),
        allowance,
      ).map((link) => ({ userId: ownerId, environmentId: link.environmentId })),
    ),
  );
}

interface PendingRow {
  readonly user_id: string;
  readonly first_zero_seen_at: string;
}

interface OwnerOutcome {
  readonly revoked: ReadonlyArray<AlsteadLinkTarget>;
  readonly retained: ReadonlyArray<AlsteadLinkTarget>;
}

/**
 * Releases one owner's links over `allowance`. The owner lock is held twice, briefly: once to pick
 * the links over the allowance and claim their tunnels, and once to revoke the rows whose tunnel
 * went. Cloudflare is called in between, outside any transaction, so a slow API never holds a
 * relay connection or the owner lock. A claim is a generation bump on the allocation, so a
 * provision or relink after it wins and its tunnel survives.
 */
function releaseOwner<C>(
  db: RelayDb.RelayDb["Service"],
  releaser: AlsteadLinkReleaser<C>,
  ownerId: string,
  allowance: ConnectAllowance,
): Effect.Effect<OwnerOutcome, never> {
  const lockOwner = db.$client.unsafe(ADVISORY_LOCK_SQL, [ownerId]);
  return Effect.gen(function* () {
    let targets: ReadonlyArray<AlsteadLinkTarget> = [];
    const claims = yield* db.$client
      .withTransaction(
        Effect.gen(function* () {
          yield* lockOwner;
          targets = yield* lockedTargets(db, ownerId, allowance);
          return yield* Effect.forEach(targets, (target) =>
            releaser.claim(target).pipe(Effect.map((claim) => ({ target, claim }))),
          );
        }),
      )
      .pipe(Effect.orElseSucceed(() => null));
    // A failed claim rolls back every claim for the owner; the next pass retries.
    if (claims === null) return { revoked: [], retained: targets };

    const released: AlsteadLinkTarget[] = [];
    const retained: AlsteadLinkTarget[] = [];
    for (const { target, claim } of claims) {
      const gone = yield* releaser.release(target, claim).pipe(
        Effect.map((value) => value === true),
        Effect.catchTags({ AlsteadReleaseFailed: () => Effect.succeed(false) }),
      );
      (gone ? released : retained).push(target);
    }
    if (released.length === 0) return { revoked: [], retained };

    // A release throw or false leaves the row active so the next pass retries. A relink that
    // brought the owner back under the allowance keeps its row.
    const finalized = yield* db.$client
      .withTransaction(
        Effect.gen(function* () {
          yield* lockOwner;
          const stillOver = yield* lockedTargets(db, ownerId, allowance);
          const revokedNow: AlsteadLinkTarget[] = [];
          const keptNow: AlsteadLinkTarget[] = [];
          for (const target of released) {
            if (!stillOver.some((row) => row.environmentId === target.environmentId)) {
              keptNow.push(target);
              continue;
            }
            const rows = yield* db.$client
              .unsafe<{ readonly environment_id: string }>(REVOKE_LINK_SQL, [
                target.userId,
                target.environmentId,
              ])
              .pipe(Effect.orElseSucceed(() => []));
            (rows.length > 0 ? revokedNow : keptNow).push(target);
          }
          return { revoked: revokedNow, retained: keptNow };
        }),
      )
      .pipe(Effect.orElseSucceed(() => ({ revoked: [], retained: released })));
    return { revoked: finalized.revoked, retained: [...retained, ...finalized.retained] };
  });
}

/**
 * One downgrade pass. Every owner with an active link is asked live for their allowance. An
 * owner over an allowance of 1 is released in the pass that reads it; an owner at 0 only after a
 * second 0 at least a sweep interval after the first (`relay_alstead_downgrade_pending`), so a
 * single bad Alstead answer releases nothing. Any answer of 1 or more forgets the first 0. Before
 * releasing, each owner is asked live once more and released only on the same answer.
 */
function sweep<C>(
  db: RelayDb.RelayDb["Service"],
  limits: RelayConfiguration.AlsteadSweepLimits,
  services: {
    readonly allowances: AlsteadConnectAllowance.AlsteadConnectAllowance["Service"];
    readonly releaser: AlsteadLinkReleaser<C>;
  },
): Effect.Effect<AlsteadSweepResult, never> {
  const { allowances, releaser } = services;
  const clearPending = (ownerId: string) =>
    db.$client.unsafe(PENDING_CLEAR_SQL, [ownerId]).pipe(Effect.ignore);
  const prunePending = db.$client.unsafe(PENDING_PRUNE_SQL).pipe(Effect.ignore);
  // Spaced, so a large sweep never spends Alstead's per-key rate limit that admissions need.
  const spacing =
    limits.ownerSpacingMillis > 0
      ? Effect.sleep(Duration.millis(limits.ownerSpacingMillis))
      : Effect.void;
  return Effect.gen(function* () {
    yield* prunePending;
    const grouped = yield* activeLinksByOwner(db);
    // A failed read confirms nobody: owners at 0 then wait for a later pass.
    const firstZeroSeenAt = yield* db.$client.unsafe<PendingRow>(PENDING_SELECT_SQL).pipe(
      Effect.map(
        (rows) =>
          new Map(
            rows.flatMap((row) =>
              Option.match(DateTime.make(row.first_zero_seen_at), {
                onNone: () => [],
                onSome: (seenAt) => [[row.user_id, seenAt.epochMilliseconds] as const],
              }),
            ),
          ),
      ),
      Effect.orElseSucceed(() => new Map<string, number>()),
    );
    // A fresh order each pass, so owners a pass runs out of time for come first later.
    const owners = yield* Random.shuffle(grouped.keys());
    const started = yield* DateTime.now;
    const startedAt = started.epochMilliseconds;
    const releasing: Array<{ readonly ownerId: string; readonly allowance: ConnectAllowance }> = [];
    let answered = 0;
    let unreached = 0;
    let pending = 0;
    for (const [index, ownerId] of owners.entries()) {
      if (index > 0) yield* spacing;
      if ((yield* Clock.currentTimeMillis) - startedAt >= limits.budgetMillis) {
        unreached = owners.length - index;
        break;
      }
      // Only a live authoritative 200 counts; a transient failure skips the owner.
      const allowance = yield* authoritativeAllowance(allowances, ownerId, { bypassCache: true });
      if (allowance === null) continue;
      answered += 1;
      const seenAt = firstZeroSeenAt.get(ownerId);
      if (allowance > 0) {
        if (seenAt !== undefined) yield* clearPending(ownerId);
        if (linksToRelease(grouped.get(ownerId) ?? [], allowance).length > 0) {
          releasing.push({ ownerId, allowance });
        }
        continue;
      }
      if (seenAt !== undefined && startedAt - seenAt >= SWEEP_CONFIRM_GAP_MILLIS) {
        releasing.push({ ownerId, allowance });
        continue;
      }
      if (seenAt === undefined) {
        yield* db.$client
          .unsafe(PENDING_MARK_SQL, [ownerId, DateTime.formatIso(started)])
          .pipe(Effect.ignore);
      }
      pending += 1;
    }
    const summary = {
      "relay.alstead.sweep.owners": owners.length,
      "relay.alstead.sweep.answered": answered,
      "relay.alstead.sweep.unreached": unreached,
      "relay.alstead.sweep.pending_owners": pending,
      "relay.alstead.sweep.releasing_owners": releasing.length,
    };
    if (sweepBreakerTripped({ releasing: releasing.length, answered }, limits)) {
      const tripped = {
        ...summary,
        "relay.alstead.sweep.breaker_tripped": true,
        "relay.alstead.sweep.max_released_owners": limits.maxReleasedOwners,
        "relay.alstead.sweep.max_released_fraction": limits.maxReleasedFraction,
        "relay.alstead.sweep.fraction_min_owners": limits.fractionMinOwners,
      };
      yield* Effect.annotateCurrentSpan(tripped);
      yield* Effect.logError(
        "Alstead downgrade sweep tripped its circuit breaker and released nothing",
        tripped,
      );
      return { ...EMPTY_SWEEP, unreached, pending, breakerTripped: true };
    }
    yield* Effect.annotateCurrentSpan({
      ...summary,
      "relay.alstead.sweep.breaker_tripped": false,
    });
    const revoked: AlsteadLinkTarget[] = [];
    const retained: AlsteadLinkTarget[] = [];
    let changed = 0;
    for (const { ownerId, allowance } of releasing) {
      yield* spacing;
      // The pass may be a minute old by now; act only on the same answer, read live again.
      const live = yield* authoritativeAllowance(allowances, ownerId, { bypassCache: true });
      if (live !== allowance) {
        changed += 1;
        if (live !== null && live > 0) yield* clearPending(ownerId);
        continue;
      }
      const outcome = yield* releaseOwner(db, releaser, ownerId, allowance);
      revoked.push(...outcome.revoked);
      retained.push(...outcome.retained);
    }
    yield* prunePending;
    yield* Effect.annotateCurrentSpan({
      "relay.alstead.sweep.recheck_changed_owners": changed,
      "relay.alstead.sweep.revoked_links": revoked.length,
      "relay.alstead.sweep.retained_links": retained.length,
    });
    return { revoked, retained, unreached, pending, breakerTripped: false };
  }).pipe(Effect.orElseSucceed(() => EMPTY_SWEEP));
}

export const layer = Layer.effect(
  AlsteadConnectAdmission,
  Effect.gen(function* () {
    const config = yield* RelayConfiguration.RelayConfiguration;
    const db = yield* RelayDb.RelayDb;
    const allowances = yield* AlsteadConnectAllowance.AlsteadConnectAllowance;
    return AlsteadConnectAdmission.of({
      checkLinkAdmission: (ownerId, environmentId) => {
        if (!config.alstead) return Effect.void;
        return Effect.gen(function* () {
          const allowance = yield* authoritativeAllowance(allowances, ownerId);
          if (allowance === null) {
            return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance_unavailable" });
          }
          if (allowance === 0) {
            return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance" });
          }
          const rows = yield* db.$client
            .unsafe<LinkRow>(
              "SELECT environment_id, created_at FROM public.relay_environment_links WHERE user_id = $1 AND revoked_at IS NULL",
              [ownerId],
            )
            .pipe(
              Effect.mapError(() => new AlsteadConnectDenied({ ownerId, reason: "query_failed" })),
            );
          const others = rows.filter((row) => row.environment_id !== environmentId);
          if (others.length >= allowance) {
            return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance" });
          }
        });
      },
      withLinkAdmission: <A, E, R>(
        ownerId: string,
        environmentId: string,
        effect: Effect.Effect<A, E, R>,
      ) => {
        if (!config.alstead) return effect;
        return Effect.gen(function* () {
          const allowance = yield* authoritativeAllowance(allowances, ownerId);
          if (allowance === null) {
            return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance_unavailable" });
          }
          if (allowance === 0) {
            return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance" });
          }
          return yield* db.$client.withTransaction(
            Effect.gen(function* () {
              yield* db.$client
                .unsafe(ADVISORY_LOCK_SQL, [ownerId])
                .pipe(
                  Effect.mapError(
                    () => new AlsteadConnectDenied({ ownerId, reason: "query_failed" }),
                  ),
                );
              const rows = yield* db.$client
                .unsafe<LinkRow>(ACTIVE_LINKS_SQL, [ownerId])
                .pipe(
                  Effect.mapError(
                    () => new AlsteadConnectDenied({ ownerId, reason: "query_failed" }),
                  ),
                );
              const others = rows.filter((row) => row.environment_id !== environmentId);
              if (others.length >= allowance) {
                return yield* new AlsteadConnectDenied({ ownerId, reason: "allowance" });
              }
              return yield* effect;
            }),
          );
        });
      },
      linksOverLimit: () => listOverLimit(db, config, allowances),
      sweepOverLimit: (releaser) => {
        if (!config.alstead) return Effect.succeed(EMPTY_SWEEP);
        return sweep(db, config.alsteadSweep ?? RelayConfiguration.DEFAULT_ALSTEAD_SWEEP_LIMITS, {
          allowances,
          releaser,
        });
      },
    });
  }),
);
