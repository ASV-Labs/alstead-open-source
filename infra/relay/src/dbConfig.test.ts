import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  refuseRetiredAlsteadHyperdrive,
  relayDatabaseMode,
  relayDatabaseShapeConfig,
  relayOwnerStageConfig,
} from "./dbConfig.ts";

const withEnv = (env: Record<string, string>) =>
  refuseRetiredAlsteadHyperdrive.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
  );

it.effect("fails the deploy loudly while ALSTEAD_HYPERDRIVE_ID is still set", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(withEnv({ ALSTEAD_HYPERDRIVE_ID: "0123abcd" }));
    expect(error._tag).toBe("ConfigError");
    expect(error.message).toContain("this relay no longer uses Alstead's database");
    expect(error.message).toContain("infra/relay/sql/alstead-connect.md cutover");
  }),
);

it.effect.each([{}, { ALSTEAD_HYPERDRIVE_ID: "" }, { ALSTEAD_HYPERDRIVE_ID: "  " }])(
  "deploys without the retired setting %o",
  (env) => withEnv(env),
);

const readDatabaseConfig = (env: Record<string, string>) =>
  Effect.all({ ownerStage: relayOwnerStageConfig, shape: relayDatabaseShapeConfig }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
  );

it.effect("keeps production as the owner of the original database by default", () =>
  Effect.gen(function* () {
    const config = yield* readDatabaseConfig({});
    expect(config).toEqual({
      ownerStage: "prod",
      shape: { name: "t3coderelay", clusterSize: "PS_80", replicas: 2 },
    });
    expect(relayDatabaseMode("prod", config.ownerStage)).toBe("shared-database");
    expect(relayDatabaseMode("dev_jordan", config.ownerStage)).toBe("stage-branch");
  }),
);

it.effect("lets a staging-only relay own a small single-node database", () =>
  Effect.gen(function* () {
    const config = yield* readDatabaseConfig({
      RELAY_OWNER_STAGE: " stg ",
      RELAY_DATABASE_NAME: "alstead-relay",
      RELAY_DATABASE_CLUSTER_SIZE: "PS_5",
      RELAY_DATABASE_REPLICAS: "0",
    });
    expect(config).toEqual({
      ownerStage: "stg",
      shape: { name: "alstead-relay", clusterSize: "PS_5", replicas: 0 },
    });
    expect(relayDatabaseMode("stg", config.ownerStage)).toBe("shared-database");
    expect(relayDatabaseMode("prod", config.ownerStage)).toBe("stage-branch");
  }),
);

it.effect("treats a blank owner stage as production", () =>
  Effect.gen(function* () {
    expect((yield* readDatabaseConfig({ RELAY_OWNER_STAGE: "  " })).ownerStage).toBe("prod");
  }),
);
