import { useEffect, useRef } from "react";

import { isElectron } from "~/env";

/**
 * Lets the system Back gesture (Android back button, iOS edge swipe in a standalone PWA)
 * close an overlay before it navigates the app.
 *
 * While `active`, the hook owns one extra history entry that carries a marker in
 * `history.state`. Back leaves that entry and closes the overlay. If the overlay closes some
 * other way, the entry is popped again, but only while it is still the top entry.
 *
 * The router's history patches `window.history.pushState` and re-reads the location on every
 * call, so the entry is pushed through the prototype method and the router never hears of it.
 * Popstates that only move across our own entry are hidden from the router when the browser
 * lets this capture listener run first; if it does not, the router sees a same-location pop,
 * which is harmless.
 */

const ENTRY_KEY = "__havenOverlayEntry";
const ROUTER_INDEX_KEY = "__TSR_index";

interface OverlayEntry {
  /** The router's index of the page underneath, so a forward navigation is not mistaken for Back. */
  routerIndex: number;
  close: () => void;
}

const entries = new Map<string, OverlayEntry>();
let entryCounter = 0;
let swallowNextPop = false;
let listeningOn: Window | null = null;

function readStateField(state: unknown, key: string): unknown {
  return typeof state === "object" && state !== null
    ? (state as Record<string, unknown>)[key]
    : undefined;
}

function readEntryId(state: unknown): string | null {
  const id = readStateField(state, ENTRY_KEY);
  return typeof id === "string" ? id : null;
}

function readRouterIndex(state: unknown): number {
  const index = readStateField(state, ROUTER_INDEX_KEY);
  return typeof index === "number" ? index : 0;
}

function goBack() {
  swallowNextPop = true;
  window.history.back();
}

function handlePopState(event: Event) {
  let hide = swallowNextPop;
  swallowNextPop = false;
  const state: unknown = window.history.state;
  const currentId = readEntryId(state);
  for (const [id, entry] of entries) {
    if (id === currentId) continue;
    entries.delete(id);
    if (readRouterIndex(state) <= entry.routerIndex) hide = true;
    entry.close();
  }
  if (hide) event.stopImmediatePropagation();
  // An entry whose overlay closed while the router navigated on top of it is left behind. It
  // shows the same page as the one below it, so step past it instead of making Back press twice.
  if (currentId !== null && !entries.has(currentId)) goBack();
}

function pushEntry(close: () => void): string {
  if (listeningOn !== window) {
    window.addEventListener("popstate", handlePopState, { capture: true });
    listeningOn = window;
  }
  const state: unknown = window.history.state;
  const id = `${Date.now().toString(36)}-${++entryCounter}`;
  entries.set(id, { routerIndex: readRouterIndex(state), close });
  const nativePushState = (Object.getPrototypeOf(window.history) as History).pushState;
  nativePushState.call(
    window.history,
    { ...(typeof state === "object" && state !== null ? state : {}), [ENTRY_KEY]: id },
    "",
  );
  return id;
}

function releaseEntry(id: string) {
  // Back already left this entry and closed the overlay.
  if (!entries.delete(id)) return;
  // A navigation that closed the overlay pushes its own entry on a microtask. A back() issued
  // before that would land on top of it and undo the navigation, so look again afterwards.
  setTimeout(() => {
    if (readEntryId(window.history.state) === id) goBack();
  }, 0);
}

/**
 * `active` should already include the small-screen condition: pass `false` where the overlay
 * is not a covering sheet. Does nothing in Electron, which has no system Back.
 */
export function useCloseOnBack(active: boolean, onClose: () => void) {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (!active || isElectron) return;
    const id = pushEntry(() => onCloseRef.current());
    return () => releaseEntry(id);
  }, [active]);
}
