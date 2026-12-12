import type { DesktopPhoneAccessState } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

// What the desktop app is doing to keep this computer awake for the phone app. Written by the
// main window's coordinator, read by Settings. Null until the desktop app answers.
let phoneAccessState: DesktopPhoneAccessState | null = null;
const listeners = new Set<() => void>();

export function setPhoneAccessState(state: DesktopPhoneAccessState): void {
  if (
    phoneAccessState !== null &&
    phoneAccessState.onAC === state.onAC &&
    phoneAccessState.holding === state.holding
  ) {
    return;
  }
  phoneAccessState = { onAC: state.onAC, holding: state.holding };
  for (const listener of listeners) listener();
}

export function usePhoneAccessState(): DesktopPhoneAccessState | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => phoneAccessState,
    () => null,
  );
}
