import Constants from "expo-constants";
import { normalizeSecureRelayUrl } from "@alstead/shared/relayUrl";

import { resolveAlsteadAuthConfig } from "./AlsteadAuthConfig";

export interface CloudPublicConfig {
  readonly relay: {
    readonly url: string | null;
  };
}

type UntrustedSection<T> = {
  readonly [Key in keyof T]?: unknown;
};

type ExpoExtra =
  | ({
      readonly [Section in keyof CloudPublicConfig]?: UntrustedSection<CloudPublicConfig[Section]>;
    } & { readonly alstead?: unknown })
  | undefined;

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolveCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  return {
    relay: {
      url: normalizeSecureRelayUrl(trimNonEmpty(extra?.relay?.url) ?? ""),
    },
  } satisfies CloudPublicConfig;
}

/**
 * The Alstead issuer, mobile client ID and this variant's redirect URI, or null
 * for a build without Sign in with Alstead. A malformed value turns sign-in off
 * rather than crashing an app that still works by pairing code.
 */
export function alsteadSignInConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  try {
    return resolveAlsteadAuthConfig(extra?.alstead);
  } catch (cause) {
    reportInvalidSignInConfig(cause);
    return null;
  }
}

let reportedInvalidSignInConfig = false;
function reportInvalidSignInConfig(cause: unknown) {
  if (reportedInvalidSignInConfig) return;
  reportedInvalidSignInConfig = true;
  console.error("[alstead-auth] Sign in with Alstead is off: its build configuration is invalid.", {
    cause,
  });
}

/**
 * Sign in with Alstead needs only the issuer and the mobile client ID, baked in
 * at build time. Direct LAN or Cloudflare Tunnel pairings can also sign in
 * without a managed relay.
 */
export function hasAlsteadSignIn(extra: ExpoExtra = Constants.expoConfig?.extra): boolean {
  return alsteadSignInConfig(extra) !== null;
}

/**
 * Managed remote access (the account's computer list, linking, push) needs a
 * relay as well as Sign in with Alstead.
 */
export function hasCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra): boolean {
  return hasAlsteadSignIn(extra) && resolveCloudPublicConfig(extra).relay.url !== null;
}
