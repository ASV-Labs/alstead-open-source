import { useSyncExternalStore } from "react";

/**
 * Shortcuts offered for opening the Herd panel from any app. A short list
 * rather than a recorder: each one is checked to be free of the common macOS
 * system shortcuts (Spotlight, input sources, Finder search).
 */
export const HERD_SHORTCUT_CHOICES = [
  { value: "Alt+Space", label: "⌥ Space" },
  { value: "Control+Alt+Space", label: "⌃⌥ Space" },
  { value: "Alt+Shift+H", label: "⌥⇧ H" },
  { value: "Control+Alt+Command+H", label: "⌃⌥⌘ H" },
] as const;

export function herdShortcutLabel(shortcut: string | null): string {
  if (shortcut === null) return "Off";
  return HERD_SHORTCUT_CHOICES.find((choice) => choice.value === shortcut)?.label ?? shortcut;
}

// Whether the desktop app could reserve the chosen shortcut. Written by the
// main window's Herd coordinator, read by Settings.
let shortcutRegistered = true;
const listeners = new Set<() => void>();

export function setHerdShortcutRegistered(registered: boolean): void {
  if (registered === shortcutRegistered) return;
  shortcutRegistered = registered;
  for (const listener of listeners) listener();
}

export function useHerdShortcutRegistered(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => shortcutRegistered,
    () => true,
  );
}
