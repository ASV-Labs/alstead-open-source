import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_SIGNING_PUBLIC_KEY_ENV,
  normalizeCliReleaseBaseUrl,
  normalizeCliReleaseSigningPublicKeys,
} from "@t3tools/shared/cliRelease";
import { connectLoopbackRedirectUri } from "@t3tools/shared/connectAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

declare const __T3CODE_BUILD_RELAY_URL__: string | undefined;
declare const __T3CODE_BUILD_ALSTEAD_AUTH_URL__: string | undefined;
declare const __T3CODE_BUILD_ALSTEAD_CLI_CLIENT_ID__: string | undefined;
declare const __T3CODE_BUILD_RELEASE_BASE_URL__: string | undefined;
declare const __T3CODE_BUILD_RELEASE_SIGNING_PUBLIC_KEY__: string | undefined;

const CLOUD_CLI_OAUTH_LOOPBACK_PORT = 34338;

function validateRelayUrl(value: string) {
  const relayUrl = normalizeSecureRelayUrl(value);
  return relayUrl === null
    ? Effect.fail(
        new Config.ConfigError(
          new Schema.SchemaError(
            new SchemaIssue.InvalidValue({
              message: "Relay URL must be a secure absolute HTTPS origin.",
            }),
          ),
        ),
      )
    : Effect.succeed(relayUrl);
}

function readBuildTimeValue(value: string | undefined): string {
  return typeof value === "undefined" ? "" : value.trim();
}

const buildTimeRelayUrl =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? ""
    : (normalizeSecureRelayUrl(__T3CODE_BUILD_RELAY_URL__) ?? "");
const buildTimeAlsteadAuthUrl = readBuildTimeValue(
  typeof __T3CODE_BUILD_ALSTEAD_AUTH_URL__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_ALSTEAD_AUTH_URL__,
);
const buildTimeAlsteadCliClientId = readBuildTimeValue(
  typeof __T3CODE_BUILD_ALSTEAD_CLI_CLIENT_ID__ === "undefined"
    ? undefined
    : __T3CODE_BUILD_ALSTEAD_CLI_CLIENT_ID__,
);
const buildTimeReleaseBaseUrl =
  typeof __T3CODE_BUILD_RELEASE_BASE_URL__ === "undefined"
    ? ""
    : (normalizeCliReleaseBaseUrl(__T3CODE_BUILD_RELEASE_BASE_URL__) ?? "");

const buildTimeReleaseSigningPublicKeys =
  typeof __T3CODE_BUILD_RELEASE_SIGNING_PUBLIC_KEY__ === "undefined"
    ? ""
    : (normalizeCliReleaseSigningPublicKeys(__T3CODE_BUILD_RELEASE_SIGNING_PUBLIC_KEY__) ?? "");

/**
 * Where runtimes are downloaded from, and how a download's `SHA256SUMS` must be
 * trusted before any digest in it is used.
 */
export interface ReleaseSource {
  /** An https folder holding `v<version>/` archives. */
  readonly baseUrl: string;
  /** Keys a `SHA256SUMS.sig` must verify with, normalized and comma joined; "" for none. */
  readonly signingPublicKeys: string;
  /**
   * Whether `SHA256SUMS` is used only after its signature verifies. False only
   * for a run-time source set without any signing key, an explicit choice to
   * trust that server's own checksums.
   */
  readonly requireSignature: boolean;
}

/**
 * One answer for `alstead update`, `alstead service install`, and service
 * self-update, so they never disagree about whether a source exists:
 *
 * - `T3CODE_RELEASE_BASE_URL` at run time wins. It must be https (no
 *   credentials, query or fragment); anything else means no source at all.
 *   Its `SHA256SUMS` must be signed by `T3CODE_RELEASE_SIGNING_PUBLIC_KEY`, or
 *   by the baked key when that is unset. With neither key, its sums are
 *   trusted as served, as before signing existed.
 * - Otherwise the source a release build was baked with, which is always
 *   signature-checked: a build baked without a key refuses to download.
 * - Otherwise none.
 *
 * A run-time key that is set but malformed verifies nothing, so downloads fail.
 */
export function resolveReleaseSource(
  runtime: {
    readonly baseUrl?: string | undefined;
    readonly signingPublicKeys?: string | undefined;
  },
  baked: { readonly baseUrl: string; readonly signingPublicKeys: string } = {
    baseUrl: buildTimeReleaseBaseUrl,
    signingPublicKeys: buildTimeReleaseSigningPublicKeys,
  },
): ReleaseSource | undefined {
  const runtimeKeys = runtime.signingPublicKeys?.trim() ?? "";
  const signingPublicKeys = runtimeKeys
    ? (normalizeCliReleaseSigningPublicKeys(runtimeKeys) ?? "")
    : baked.signingPublicKeys;
  const runtimeUrl = runtime.baseUrl?.trim() ?? "";
  if (runtimeUrl) {
    const baseUrl = normalizeCliReleaseBaseUrl(runtimeUrl);
    if (baseUrl === null) return undefined;
    return {
      baseUrl,
      signingPublicKeys,
      requireSignature: signingPublicKeys !== "" || runtimeKeys !== "",
    };
  }
  if (!baked.baseUrl) return undefined;
  return { baseUrl: baked.baseUrl, signingPublicKeys, requireSignature: true };
}

/** Whether a source can install anything: it has a key whenever it needs one. */
export function releaseSourceUsable(source: ReleaseSource | undefined): source is ReleaseSource {
  return source !== undefined && (!source.requireSignature || source.signingPublicKeys !== "");
}

/** {@link resolveReleaseSource} from a process environment. */
export function releaseSourceFromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): ReleaseSource | undefined {
  return resolveReleaseSource({
    baseUrl: env[CLI_RELEASE_BASE_URL_ENV],
    signingPublicKeys: env[CLI_RELEASE_SIGNING_PUBLIC_KEY_ENV],
  });
}

export const releaseSourceConfig = Config.all({
  baseUrl: Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option),
  signingPublicKeys: Config.String(CLI_RELEASE_SIGNING_PUBLIC_KEY_ENV).pipe(Config.option),
}).pipe(
  Config.map(({ baseUrl, signingPublicKeys }) =>
    resolveReleaseSource({
      baseUrl: Option.getOrUndefined(baseUrl),
      signingPublicKeys: Option.getOrUndefined(signingPublicKeys),
    }),
  ),
);

export function makeRelayUrlConfig(fallback = buildTimeRelayUrl) {
  const runtimeConfig = Config.NonEmptyString("T3CODE_RELAY_URL");
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.mapEffect(validateRelayUrl),
  );
}

export const relayUrlConfig = makeRelayUrlConfig();

function validateAlsteadOrigin(value: string) {
  try {
    const url = new URL(value);
    const isLoopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    if (
      (url.protocol !== "https:" && !isLoopbackHttp) ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw new Error("invalid Alstead origin");
    }
    return Effect.succeed(url.origin);
  } catch {
    return Effect.fail(
      new Config.ConfigError(
        new Schema.SchemaError(
          new SchemaIssue.InvalidValue({
            message: "Alstead URL must be an absolute HTTPS origin (or HTTP loopback origin).",
          }),
        ),
      ),
    );
  }
}

function makePublicValueConfig(name: string, fallback: string) {
  const runtimeConfig = Config.NonEmptyString(name);
  return (fallback ? runtimeConfig.pipe(Config.withDefault(fallback)) : runtimeConfig).pipe(
    Config.map((value) => value.trim()),
  );
}

/**
 * Sign in with Alstead for the CLI. The browser leg opens Alstead's
 * `/connect/authorize` page with the loopback redirect URI; the token endpoint
 * and, for headless hosts, the device authorization endpoint are contacted
 * directly. Both values fall back to the ones the build was configured with.
 */
export interface CloudCliOAuthConfig {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly deviceAuthorizationEndpoint: string;
  readonly clientId: string;
  readonly loopbackPort: number;
  readonly redirectUri: string;
  readonly scopes: ReadonlyArray<string>;
}

export function makeCloudCliOAuthConfig({
  alsteadAuthUrlFallback = buildTimeAlsteadAuthUrl,
  alsteadCliClientIdFallback = buildTimeAlsteadCliClientId,
}: {
  readonly alsteadAuthUrlFallback?: string;
  readonly alsteadCliClientIdFallback?: string;
} = {}) {
  return Config.all({
    issuer: makePublicValueConfig("T3CODE_ALSTEAD_AUTH_URL", alsteadAuthUrlFallback).pipe(
      Config.mapEffect(validateAlsteadOrigin),
    ),
    clientId: makePublicValueConfig("T3CODE_ALSTEAD_CLI_CLIENT_ID", alsteadCliClientIdFallback),
  }).pipe(
    Config.map(({ issuer, clientId }): CloudCliOAuthConfig => ({
      authorizationEndpoint: `${issuer}/connect/authorize`,
      tokenEndpoint: `${issuer}/api/connect/token`,
      deviceAuthorizationEndpoint: `${issuer}/api/connect/device`,
      clientId,
      loopbackPort: CLOUD_CLI_OAUTH_LOOPBACK_PORT,
      redirectUri: connectLoopbackRedirectUri(CLOUD_CLI_OAUTH_LOOPBACK_PORT),
      scopes: ["connect"],
    })),
  );
}

export const cloudCliOAuthConfig = makeCloudCliOAuthConfig();

/** Sign in with Alstead needs only the issuer and the CLI client id; no relay. */
export const hasAlsteadSignInConfig = Boolean(
  (process.env.T3CODE_ALSTEAD_AUTH_URL?.trim() || buildTimeAlsteadAuthUrl) &&
  (process.env.T3CODE_ALSTEAD_CLI_CLIENT_ID?.trim() || buildTimeAlsteadCliClientId),
);

/** Managed remote access needs a relay as well as Sign in with Alstead. */
export const hasCloudPublicConfig = Boolean(
  (normalizeSecureRelayUrl(process.env.T3CODE_RELAY_URL ?? "") ?? buildTimeRelayUrl) &&
  hasAlsteadSignInConfig,
);
