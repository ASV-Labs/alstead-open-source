import {
  APPEARANCE_MESSAGE,
  APPEARANCE_PROTOCOL_VERSION,
  APPEARANCE_READY_MESSAGE,
  type AppearanceReadyMessage,
} from "@alstead/contracts/alsteadContract";

import { readEmbedHost, setHostAppearance, type HostAppearance } from "./hostAppearance";

/**
 * Appearance protocol, Workshop half (contract v1, see alsteadContract.ts).
 *
 * While Alstead frames this client (`startEmbedHost` found `?embed=alstead`), the client posts
 * `alstead:appearance-ready` to its parent once it can apply a theme, and then applies every
 * `alstead:appearance` message that comes back. Alstead answers the ready with the desk's current
 * appearance and re-sends on every change.
 *
 * Trust comes from the framing origin, taken from `document.referrer`: Alstead's frames are
 * declared `referrerPolicy="origin"`, which sends exactly the origin and survives the https → http
 * step down to a loopback computer. Workshop has no other knowledge of who framed it (the managed
 * client handshake lives in Alstead's static client, not here, and the Connect issuer is a
 * build-time setting the shipped build does not carry). A frame that navigates itself gets its own
 * previous URL as referrer, so the origin is remembered for the frame's session the same way the
 * host is, and a same-origin referrer falls back to that memory.
 *
 * Every outgoing message targets that exact origin, never "*", and every incoming one must come
 * from that origin AND from `window.parent`: an origin alone is forgeable by any frame served from
 * it, a window alone says nothing about where its code came from. Without a trusted origin nothing
 * is posted and nothing is accepted.
 */
export const EMBED_HOST_ORIGIN_STORAGE_KEY = "alstead:embed-host-origin";

const READY_MESSAGE: AppearanceReadyMessage = {
  type: APPEARANCE_READY_MESSAGE,
  version: APPEARANCE_PROTOCOL_VERSION,
};

/** An http(s) origin with nothing else in it, or null. */
function parseOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Decide which origin framed this document. Pure, so the rule is testable without a browser. */
export function resolveFramingOrigin(input: {
  readonly referrer: string;
  readonly selfOrigin: string;
  readonly rememberedOrigin: string | null;
}): string | null {
  const fromReferrer = parseOrigin(input.referrer);
  if (fromReferrer !== null && fromReferrer !== input.selfOrigin) return fromReferrer;
  const remembered = parseOrigin(input.rememberedOrigin);
  return remembered !== null && remembered !== input.selfOrigin ? remembered : null;
}

/**
 * The appearance carried by a well-formed `alstead:appearance` message from the expected window
 * and origin, or null. Both checks are required; see the module comment.
 */
export function readHostAppearanceMessage(
  event: Pick<MessageEvent, "origin" | "data"> & { readonly source?: unknown },
  expected: { readonly origin: string; readonly source: unknown },
): HostAppearance | null {
  if (event.origin !== expected.origin) return null;
  if (!expected.source || event.source !== expected.source) return null;
  const data: unknown = event.data;
  if (!data || typeof data !== "object") return null;
  const message = data as { type?: unknown; version?: unknown; appearance?: unknown };
  if (message.type !== APPEARANCE_MESSAGE) return null;
  if (message.version !== APPEARANCE_PROTOCOL_VERSION) return null;
  return message.appearance === "light" || message.appearance === "dark"
    ? message.appearance
    : null;
}

/** The slice of `window` the bridge touches, so tests can hand in a plain object. */
export type BridgeWindow = {
  readonly parent: unknown;
  readonly location: { readonly origin: string };
  readonly document: { readonly referrer: string };
  readonly sessionStorage?: Pick<Storage, "getItem" | "setItem">;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

export interface HostAppearanceBridge {
  /** The origin every message is sent to and accepted from. */
  readonly origin: string;
  /** Installs the listener, then posts ready. A second call does nothing. */
  start(): void;
  /** Removes the listener. Ready is not posted again by a later `start()`. */
  stop(): void;
}

function readRememberedOrigin(win: BridgeWindow): string | null {
  try {
    return win.sessionStorage?.getItem(EMBED_HOST_ORIGIN_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function rememberOrigin(win: BridgeWindow, origin: string): void {
  try {
    win.sessionStorage?.setItem(EMBED_HOST_ORIGIN_STORAGE_KEY, origin);
  } catch {
    // Blocked storage only means a self-navigation of the frame loses the bridge until reload.
  }
}

/**
 * Builds the bridge for a framed document, or returns null when there is no trusted origin to
 * speak to. Pure apart from the storage read; `start()` does the work.
 */
export function createHostAppearanceBridge(
  win: BridgeWindow,
  apply: (appearance: HostAppearance) => void = setHostAppearance,
): HostAppearanceBridge | null {
  const origin = resolveFramingOrigin({
    referrer: win.document.referrer,
    selfOrigin: win.location.origin,
    rememberedOrigin: readRememberedOrigin(win),
  });
  if (origin === null) return null;
  const parent = win.parent as { postMessage(message: unknown, targetOrigin: string): void };
  let listening = false;
  let readySent = false;
  const receive = (event: MessageEvent) => {
    const appearance = readHostAppearanceMessage(event, { origin, source: win.parent });
    if (appearance !== null) apply(appearance);
  };
  return {
    origin,
    start() {
      if (listening) return;
      listening = true;
      rememberOrigin(win, origin);
      // Listener first, so an answer that crosses the ready is not lost.
      win.addEventListener("message", receive);
      if (readySent) return;
      readySent = true;
      parent.postMessage(READY_MESSAGE, origin);
    },
    stop() {
      if (!listening) return;
      listening = false;
      win.removeEventListener("message", receive);
    },
  };
}

let started: HostAppearanceBridge | null = null;

/**
 * Run once from the app entry, after `startEmbedHost` has marked the document and the theme
 * store has applied its first theme. Returns the bridge, or null when this document is not framed
 * by Alstead or the framing origin is unknown.
 */
export function startHostAppearanceBridge(
  win: BridgeWindow | undefined = typeof window === "undefined" ? undefined : window,
): HostAppearanceBridge | null {
  if (started) return started;
  if (win === undefined || readEmbedHost() !== "alstead") return null;
  const bridge = createHostAppearanceBridge(win);
  if (bridge === null) return null;
  started = bridge;
  bridge.start();
  return bridge;
}
