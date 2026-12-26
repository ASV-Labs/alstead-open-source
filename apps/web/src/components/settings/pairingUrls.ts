import { PAIRING_PATH } from "@alstead/contracts/alsteadContract";
import { isLoopbackHostname } from "../../environments/primary/target";
import { buildHostedPairingUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "../../pairingUrl";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string | null {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return null;
  }
  url.pathname = PAIRING_PATH;
  return setPairingTokenOnUrl(url, credential).toString();
}

export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
  });
}

/**
 * This page's own `/pair` link, when it is one another client could open: an http(s) page on a
 * host other than loopback. Otherwise null, and the row offers the code alone.
 *
 * The desktop app's renderer is served from its own registered scheme, which nothing outside the
 * app can open. Offering that page's link handed people an app-internal `haven://app/pair#token=…`
 * that no browser, phone or Alstead could use, and drew a QR code of it. Loopback is excluded for
 * the same reason: no other device can reach it.
 */
export function resolveCurrentOriginPairingUrl(pageUrl: string, credential: string): string | null {
  let url: URL;
  try {
    url = new URL(PAIRING_PATH, pageUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (isLoopbackHostname(url.hostname)) return null;
  return setPairingTokenOnUrl(url, credential).toString();
}
