import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { AlsteadRelayServiceKey } from "./auth/AlsteadConnectConfig.ts";

export const ApnsEnvironment = Schema.Literals(["sandbox", "production"]);
export type ApnsEnvironment = typeof ApnsEnvironment.Type;

export const ManagedEndpointCleanupMode = Schema.Literals(["off", "dry-run", "enabled"]);
export type ManagedEndpointCleanupMode = typeof ManagedEndpointCleanupMode.Type;
const decodeManagedEndpointCleanupMode = Schema.decodeUnknownEffect(ManagedEndpointCleanupMode);

const RELAY_TUNNEL_CLEANUP_MODE = "RELAY_TUNNEL_CLEANUP_MODE";
/** Separate switch for tunnels whose host never registered recovery. */
const RELAY_LEGACY_TUNNEL_CLEANUP_MODE = "RELAY_LEGACY_TUNNEL_CLEANUP_MODE";

const cleanupModeConfig = (name: string) =>
  Config.String(name).pipe(
    Config.withDefault("off"),
    Config.map((value) => value.trim() || "off"),
    Config.mapEffect((value) =>
      decodeManagedEndpointCleanupMode(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  );

export const managedEndpointCleanupModeConfig = cleanupModeConfig(RELAY_TUNNEL_CLEANUP_MODE);
export const legacyManagedEndpointCleanupModeConfig = cleanupModeConfig(
  RELAY_LEGACY_TUNNEL_CLEANUP_MODE,
);

/**
 * Overrides the 7-day legacy grace period, in minutes, so the disposable
 * canary stage can exercise legacy cleanup. Ignored on the prod stage.
 */
const RELAY_LEGACY_TUNNEL_GRACE_MINUTES = "RELAY_LEGACY_TUNNEL_GRACE_MINUTES";

// A zero or negative override would be ignored at runtime, silently leaving
// the canary on the 7-day grace period, so reject it when the deploy reads it.
export const legacyTunnelGraceMinutesConfig = Config.option(
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES,
  ),
);

/**
 * Limits on the 5-minute Alstead downgrade sweep. The circuit breaker releases nothing in a pass
 * where more than `maxReleasedOwners` owners would lose links, or, once Alstead answered for at
 * least `fractionMinOwners` owners, more than `maxReleasedFraction` of them (from two owners up):
 * one bad Alstead answer must not tear down the fleet. Below `fractionMinOwners` only the absolute
 * cap applies, because in a small fleet two ordinary lapses are already a large fraction.
 * Allowance calls are spaced by `ownerSpacingMillis` and stop after `budgetMillis`; owners not
 * reached are skipped until a later pass, never released.
 */
export interface AlsteadSweepLimits {
  readonly maxReleasedOwners: number;
  readonly maxReleasedFraction: number;
  readonly fractionMinOwners: number;
  readonly ownerSpacingMillis: number;
  readonly budgetMillis: number;
}

export const DEFAULT_ALSTEAD_SWEEP_LIMITS: AlsteadSweepLimits = {
  maxReleasedOwners: 5,
  maxReleasedFraction: 0.2,
  fractionMinOwners: 20,
  ownerSpacingMillis: 250,
  budgetMillis: 60_000,
};

const nonNegativeInt = (name: string, fallback: number) =>
  Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
    name,
  ).pipe(Config.withDefault(fallback));

export const alsteadSweepLimitsConfig: Config.Config<AlsteadSweepLimits> = Config.all({
  maxReleasedOwners: nonNegativeInt(
    "ALSTEAD_SWEEP_MAX_RELEASED_OWNERS",
    DEFAULT_ALSTEAD_SWEEP_LIMITS.maxReleasedOwners,
  ),
  maxReleasedFraction: Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
    "ALSTEAD_SWEEP_MAX_RELEASED_FRACTION",
  ).pipe(Config.withDefault(DEFAULT_ALSTEAD_SWEEP_LIMITS.maxReleasedFraction)),
  fractionMinOwners: nonNegativeInt(
    "ALSTEAD_SWEEP_FRACTION_MIN_OWNERS",
    DEFAULT_ALSTEAD_SWEEP_LIMITS.fractionMinOwners,
  ),
  ownerSpacingMillis: nonNegativeInt(
    "ALSTEAD_SWEEP_OWNER_SPACING_MS",
    DEFAULT_ALSTEAD_SWEEP_LIMITS.ownerSpacingMillis,
  ),
  budgetMillis: Config.schema(
    Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0))),
    "ALSTEAD_SWEEP_BUDGET_MS",
  ).pipe(Config.withDefault(DEFAULT_ALSTEAD_SWEEP_LIMITS.budgetMillis)),
});

export interface ApnsCredentials {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: Redacted.Redacted<string>;
  readonly bundleId: string;
  readonly environment: ApnsEnvironment;
}

export class RelayConfiguration extends Context.Service<
  RelayConfiguration,
  {
    readonly relayIssuer: string;
    readonly apns: ApnsCredentials | null;
    readonly fcmServiceAccount?: Redacted.Redacted<string>;
    readonly clerkSecretKey?: Redacted.Redacted<string>;
    readonly clerkPublishableKey?: string;
    readonly clerkJwtAudience?: string;
    /**
     * Set only when the issuer, current Ed25519 key and relay service key are all present and valid.
     * Any incomplete or invalid Alstead setting fails startup instead of falling back to Clerk.
     * Absence of every Alstead setting keeps the Clerk path, which then requires Clerk settings.
     */
    readonly alstead?: {
      readonly issuer: string;
      readonly current: { readonly kid: string; readonly rawPublicKey: Uint8Array };
      readonly previous?: { readonly kid: string; readonly rawPublicKey: Uint8Array };
      /** Signs the relay's allowance calls to `${issuer}/api/connect/allowance`. */
      readonly relayServiceKey: AlsteadRelayServiceKey;
    };
    readonly apnsDeliveryJobSigningSecret: Redacted.Redacted<string>;
    readonly cloudMintPrivateKey: Redacted.Redacted<string>;
    readonly cloudMintPublicKey: string;
    readonly managedEndpointBaseDomain: string | undefined;
    readonly managedEndpointNamespace: string | undefined;
    readonly managedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    readonly legacyManagedEndpointCleanupMode?: ManagedEndpointCleanupMode;
    /** Canary-only override of the legacy grace period; ignored on prod. */
    readonly legacyTunnelGraceMinutes?: number;
    /** Unset means {@link DEFAULT_ALSTEAD_SWEEP_LIMITS}. */
    readonly alsteadSweep?: AlsteadSweepLimits;
  }
>()("t3code-relay/Config/RelayConfiguration") {}

export const make = (configuration: RelayConfiguration["Service"]) =>
  RelayConfiguration.of(configuration);

export const layer = (configuration: RelayConfiguration["Service"]) =>
  Layer.succeed(RelayConfiguration, make(configuration));
