import { EMBED_PARAM as CONTRACT_EMBED_PARAM } from "@alstead/contracts/alsteadContract";
import type { ThemeAppearance } from "@alstead/shared/themePalettes";

/**
 * Host appearance: Alstead's Workshop section frames this client at `/?embed=alstead`, and the
 * client then wears Alstead's look so it reads as part of the page around it.
 *
 * - Both the parameter and a frame are required, so the same link in a normal tab changes nothing.
 * - The choice lasts for the frame's browser session (sessionStorage), because the frame's own
 *   reloads no longer carry the parameter once it has been taken off the visible URL.
 * - Only the `embed` parameter is removed. The hash can carry pairing data and is left alone.
 * - Nothing is fetched or reported: the host only selects a palette that ships with the client
 *   (hostTheme.ts, kept out of this module so the bootstrap entry stays small).
 *
 * `index.html` mirrors the detection (without the URL change) so the boot splash is already
 * dark before this module runs.
 */
export type EmbedHost = "alstead";

const [EMBED_PARAM, ALSTEAD_EMBED_VALUE] = CONTRACT_EMBED_PARAM;
export const EMBED_HOST_STORAGE_KEY = "alstead:embed-host";

export interface EmbedHostResolution {
  readonly host: EmbedHost | null;
  /** The URL to show instead of the current one, or null to leave it unchanged. */
  readonly cleanedUrl: string | null;
}

/** Decide the host for a page load. Pure, so the rule can be tested without a browser. */
export function resolveEmbedHost(input: {
  readonly href: string;
  readonly framed: boolean;
  readonly rememberedHost: string | null;
}): EmbedHostResolution {
  // A top-level tab ignores the parameter entirely, including leaving its URL as it is.
  if (!input.framed) return { host: null, cleanedUrl: null };
  const url = new URL(input.href);
  if (url.searchParams.get(EMBED_PARAM) === ALSTEAD_EMBED_VALUE) {
    url.searchParams.delete(EMBED_PARAM);
    return { host: "alstead", cleanedUrl: url.toString() };
  }
  return {
    host: input.rememberedHost === ALSTEAD_EMBED_VALUE ? "alstead" : null,
    cleanedUrl: null,
  };
}

function isFramed(win: Window): boolean {
  try {
    return win.self !== win.top;
  } catch {
    // Only a frame can be denied access to its top window.
    return true;
  }
}

function readRememberedHost(win: Window): string | null {
  try {
    return win.sessionStorage.getItem(EMBED_HOST_STORAGE_KEY);
  } catch {
    return null;
  }
}

function rememberHost(win: Window, host: EmbedHost): void {
  try {
    win.sessionStorage.setItem(EMBED_HOST_STORAGE_KEY, host);
  } catch {
    // Blocked storage only means a reload of the frame falls back to the stock look.
  }
}

/**
 * Run once at startup, before the router reads the URL and before the theme is applied. Marks the
 * document with `data-host` and returns the host, or null for the stock look.
 */
export function startEmbedHost(
  win: Window | undefined = typeof window === "undefined" ? undefined : window,
): EmbedHost | null {
  if (win === undefined || !isFramed(win)) return null;
  const { host, cleanedUrl } = resolveEmbedHost({
    href: win.location.href,
    framed: true,
    rememberedHost: readRememberedHost(win),
  });
  if (host === null) return null;
  rememberHost(win, host);
  if (cleanedUrl !== null) {
    win.history.replaceState(win.history.state, "", cleanedUrl);
  }
  win.document.documentElement.dataset.host = host;
  return host;
}

/** The host this document is framed by, as marked by `startEmbedHost`. */
export function readEmbedHost(): EmbedHost | null {
  if (typeof document === "undefined") return null;
  return document.documentElement?.dataset?.host === ALSTEAD_EMBED_VALUE ? "alstead" : null;
}

/**
 * The appearance the framing host asked for over the appearance protocol (hostAppearanceBridge.ts).
 * Dark until Alstead says otherwise: the boot splash starts on Alstead's dark palette, so the
 * first frame matches the desk's default (night) and a light desk corrects it one message later.
 */
export type HostAppearance = ThemeAppearance;

let hostAppearance: HostAppearance = "dark";
const hostAppearanceListeners = new Set<() => void>();

export function readHostAppearance(): HostAppearance {
  return hostAppearance;
}

/** Records the host's appearance and tells subscribers (the theme store) to re-apply. */
export function setHostAppearance(next: HostAppearance): void {
  if (next === hostAppearance) return;
  hostAppearance = next;
  for (const listener of hostAppearanceListeners) listener();
}

export function subscribeHostAppearance(listener: () => void): () => void {
  hostAppearanceListeners.add(listener);
  return () => {
    hostAppearanceListeners.delete(listener);
  };
}
