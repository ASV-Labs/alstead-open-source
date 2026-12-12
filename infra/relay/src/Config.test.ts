import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  legacyManagedEndpointCleanupModeConfig,
  alsteadSweepLimitsConfig,
  DEFAULT_ALSTEAD_SWEEP_LIMITS,
  legacyTunnelGraceMinutesConfig,
  managedEndpointCleanupModeConfig,
} from "./Config.ts";

it.effect.each([
  { name: "missing", env: {}, expected: "off" },
  { name: "empty", env: { RELAY_TUNNEL_CLEANUP_MODE: "" }, expected: "off" },
  { name: "whitespace", env: { RELAY_TUNNEL_CLEANUP_MODE: "  \t" }, expected: "off" },
  { name: "off", env: { RELAY_TUNNEL_CLEANUP_MODE: "off" }, expected: "off" },
  {
    name: "dry-run",
    env: { RELAY_TUNNEL_CLEANUP_MODE: "dry-run" },
    expected: "dry-run",
  },
  { name: "enabled", env: { RELAY_TUNNEL_CLEANUP_MODE: "enabled" }, expected: "enabled" },
] as const)("loads $name cleanup mode as $expected", ({ env, expected }) =>
  Effect.gen(function* () {
    const provider = ConfigProvider.fromEnv({ env });
    expect(yield* managedEndpointCleanupModeConfig.parse(provider)).toBe(expected);
  }),
);

it.effect("rejects an invalid cleanup mode", () =>
  Effect.gen(function* () {
    const provider = ConfigProvider.fromEnv({
      env: { RELAY_TUNNEL_CLEANUP_MODE: "delete-everything" },
    });
    const error = yield* Effect.flip(managedEndpointCleanupModeConfig.parse(provider));

    expect(error._tag).toBe("ConfigError");
    expect(error.message).toContain('Expected "off" | "dry-run" | "enabled"');
  }),
);

it.effect("reads the legacy cleanup mode independently of the main one", () =>
  Effect.gen(function* () {
    const provider = ConfigProvider.fromEnv({
      env: { RELAY_TUNNEL_CLEANUP_MODE: "enabled", RELAY_LEGACY_TUNNEL_CLEANUP_MODE: "dry-run" },
    });
    expect(yield* managedEndpointCleanupModeConfig.parse(provider)).toBe("enabled");
    expect(yield* legacyManagedEndpointCleanupModeConfig.parse(provider)).toBe("dry-run");
    expect(
      yield* legacyManagedEndpointCleanupModeConfig.parse(ConfigProvider.fromEnv({ env: {} })),
    ).toBe("off");
  }),
);

it.effect.each([
  { name: "missing", env: {}, expected: Option.none() },
  {
    name: "positive",
    env: { RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "10" },
    expected: Option.some(10),
  },
] as const)("loads a $name legacy grace override", ({ env, expected }) =>
  Effect.gen(function* () {
    const minutes = yield* legacyTunnelGraceMinutesConfig.parse(ConfigProvider.fromEnv({ env }));
    expect(minutes).toEqual(expected);
  }),
);

it.effect.each(["0", "-10"])("rejects a grace override of %s minutes", (value) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      legacyTunnelGraceMinutesConfig.parse(
        ConfigProvider.fromEnv({ env: { RELAY_LEGACY_TUNNEL_GRACE_MINUTES: value } }),
      ),
    );
    expect(error._tag).toBe("ConfigError");
  }),
);

it.effect("defaults the Alstead sweep limits and reads overrides", () =>
  Effect.gen(function* () {
    expect(yield* alsteadSweepLimitsConfig.parse(ConfigProvider.fromEnv({ env: {} }))).toEqual(
      DEFAULT_ALSTEAD_SWEEP_LIMITS,
    );
    expect(
      yield* alsteadSweepLimitsConfig.parse(
        ConfigProvider.fromEnv({
          env: {
            ALSTEAD_SWEEP_MAX_RELEASED_OWNERS: "0",
            ALSTEAD_SWEEP_MAX_RELEASED_FRACTION: "0.5",
            ALSTEAD_SWEEP_FRACTION_MIN_OWNERS: "50",
            ALSTEAD_SWEEP_OWNER_SPACING_MS: "100",
            ALSTEAD_SWEEP_BUDGET_MS: "30000",
          },
        }),
      ),
    ).toEqual({
      maxReleasedOwners: 0,
      maxReleasedFraction: 0.5,
      fractionMinOwners: 50,
      ownerSpacingMillis: 100,
      budgetMillis: 30000,
    });
  }),
);

it.effect.each([
  { ALSTEAD_SWEEP_MAX_RELEASED_OWNERS: "-1" },
  { ALSTEAD_SWEEP_MAX_RELEASED_FRACTION: "1.5" },
  { ALSTEAD_SWEEP_FRACTION_MIN_OWNERS: "-5" },
  { ALSTEAD_SWEEP_FRACTION_MIN_OWNERS: "2.5" },
  { ALSTEAD_SWEEP_FRACTION_MIN_OWNERS: "twenty" },
  { ALSTEAD_SWEEP_OWNER_SPACING_MS: "2.5" },
  { ALSTEAD_SWEEP_BUDGET_MS: "0" },
])("rejects an unsafe Alstead sweep limit %o", (env) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      alsteadSweepLimitsConfig.parse(ConfigProvider.fromEnv({ env })),
    );
    expect(error._tag).toBe("ConfigError");
  }),
);
