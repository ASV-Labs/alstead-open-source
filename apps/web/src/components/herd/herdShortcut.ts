import { useSyncExternalStore } from "react";
import { isMacPlatform, isWindowsPlatform } from "~/lib/utils";

/**
 * Shortcuts offered for opening the Herd panel from any app. A short list
 * rather than a recorder: each one is checked to be free of common OS system
 * shortcuts. Labels adapt to macOS glyphs vs Windows/Linux key names.
 */
const HERD_SHORTCUT_DEFINITIONS = [
  {
    value: "Alt+Space",
    macLabel: "⌥ Space",
    windowsLabel: "Alt+Space",
    linuxLabel: "Alt+Space",
  },
  {
    value: "Control+Alt+Space",
    macLabel: "⌃⌥ Space",
    windowsLabel: "Ctrl+Alt+Space",
    linuxLabel: "Ctrl+Alt+Space",
  },
  {
    value: "Alt+Shift+H",
    macLabel: "⌥⇧ H",
    windowsLabel: "Alt+Shift+H",
    linuxLabel: "Alt+Shift+H",
  },
  {
    value: "Control+Alt+Command+H",
    macLabel: "⌃⌥⌘ H",
    windowsLabel: "Ctrl+Alt+Win+H",
    linuxLabel: "Ctrl+Alt+Super+H",
  },
] as const;

function currentBrowserPlatform(): string {
  return typeof navigator !== "undefined" ? navigator.platform : "";
}

export function getHerdShortcutChoices(
  platform: string = currentBrowserPlatform(),
): ReadonlyArray<{ readonly value: string; readonly label: string }> {
  const isMac = isMacPlatform(platform);
  const isWin = isWindowsPlatform(platform);
  return HERD_SHORTCUT_DEFINITIONS.map((choice) => ({
    value: choice.value,
    label: isMac ? choice.macLabel : isWin ? choice.windowsLabel : choice.linuxLabel,
  }));
}

export const HERD_SHORTCUT_CHOICES = getHerdShortcutChoices();

export function herdShortcutLabel(
  shortcut: string | null,
  platform: string = currentBrowserPlatform(),
): string {
  if (shortcut === null) return "Off";
  return (
    getHerdShortcutChoices(platform).find((choice) => choice.value === shortcut)?.label ?? shortcut
  );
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
