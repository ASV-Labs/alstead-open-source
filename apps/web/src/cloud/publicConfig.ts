import { normalizeSecureRelayUrl } from "@alstead/shared/relayUrl";

export interface CloudPublicConfig {
  readonly relayUrl: string | null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  return {
    relayUrl: normalizeSecureRelayUrl(
      (import.meta.env.VITE_ALSTEAD_RELAY_URL as string | undefined) ?? "",
    ),
  };
}

/**
 * Sign in with Alstead needs only the Alstead issuer, chosen at build time. Testers on the local
 * network, Tailscale or SSH sign in without any relay.
 */
export function hasAlsteadSignIn(): boolean {
  return Boolean((import.meta.env.VITE_ALSTEAD_AUTH_URL as string | undefined)?.trim());
}

/** Managed remote access needs a relay as well as Sign in with Alstead. */
export function hasCloudPublicConfig(): boolean {
  return Boolean(resolveCloudPublicConfig().relayUrl && hasAlsteadSignIn());
}

/**
 * Where Use from your phone points people to get the phone app, baked at build time from
 * `ALSTEAD_PHONE_APP_URL`. Null when unset or not https: the settings then give text-only
 * instructions instead of a QR code.
 */
export function resolvePhoneAppUrl(): string | null {
  return normalizeSecureUrl(
    (import.meta.env.VITE_ALSTEAD_PHONE_APP_URL as string | undefined)?.trim() ?? "",
  );
}
