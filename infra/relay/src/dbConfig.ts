import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export type RelayDatabaseMode = "shared-database" | "stage-branch";

/** The stage that owns the retained database and DNS zones unless `RELAY_OWNER_STAGE` names another. */
export const DEFAULT_RELAY_OWNER_STAGE = "prod";

/**
 * The stage that creates (or adopts) the retained PlanetScale database and the DNS zones. Every
 * other stage references that stage's resources, so it must be deployed first. A deployment that
 * has no production yet, such as a staging-only relay, names its own stage here.
 */
export const relayOwnerStageConfig = Config.String("RELAY_OWNER_STAGE").pipe(
  Config.map((value) => value.trim()),
  Config.withDefault(DEFAULT_RELAY_OWNER_STAGE),
  Config.map((value) => value || DEFAULT_RELAY_OWNER_STAGE),
);

/** Shape of the database the owner stage creates. Create-only: changing it later does nothing. */
export const relayDatabaseShapeConfig = Config.all({
  name: Config.String("RELAY_DATABASE_NAME").pipe(Config.withDefault("t3coderelay")),
  clusterSize: Config.String("RELAY_DATABASE_CLUSTER_SIZE").pipe(Config.withDefault("PS_80")),
  replicas: Config.Int("RELAY_DATABASE_REPLICAS").pipe(Config.withDefault(2)),
});

export function relayDatabaseMode(stage: string, ownerStage: string): RelayDatabaseMode {
  return stage === ownerStage ? "shared-database" : "stage-branch";
}

/** The retired setting that pointed an Alstead-mode relay at Alstead's own database. */
export const RETIRED_ALSTEAD_HYPERDRIVE_ID = "ALSTEAD_HYPERDRIVE_ID";

/**
 * Fails the deploy while `ALSTEAD_HYPERDRIVE_ID` is still set. A stage that had it kept its links,
 * credentials and tunnel allocations in Alstead's database; deploying it now would quietly switch
 * it to the relay's own database and orphan all of that. A blank value never selected Alstead's
 * database, so it is ignored.
 */
export const refuseRetiredAlsteadHyperdrive = Effect.gen(function* () {
  const value = yield* Config.option(Config.String(RETIRED_ALSTEAD_HYPERDRIVE_ID));
  if (Option.isNone(value) || value.value.trim().length === 0) return;
  return yield* Effect.fail(
    new Config.ConfigError(
      new ConfigProvider.SourceError({
        message: `${RETIRED_ALSTEAD_HYPERDRIVE_ID} is set, but this relay no longer uses Alstead's database; see infra/relay/sql/alstead-connect.md cutover. Remove the setting only after following that section.`,
      }),
    ),
  );
});
