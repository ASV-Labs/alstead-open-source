import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { setHerdShortcutRegistered } from "./herdShortcut";

/**
 * Main window only. Sends the Herd settings to the desktop app, which owns
 * the menu-bar item and the global shortcut, and opens the threads the Herd
 * panel asks for.
 */
export function HerdDesktopCoordinator() {
  const navigate = useNavigate();
  const enabled = useClientSettings((settings) => settings.herdPanelEnabled);
  const shortcut = useClientSettings((settings) => settings.herdShortcut);
  const herd = window.desktopBridge?.herd;

  useEffect(() => {
    if (herd === undefined) return;
    let current = true;
    void herd
      .configure({ enabled, shortcut: enabled ? shortcut : null })
      .then((result) => {
        if (current) setHerdShortcutRegistered(result.shortcutRegistered);
      })
      .catch(() => {
        if (current) setHerdShortcutRegistered(shortcut === null);
      });
    return () => {
      current = false;
    };
  }, [enabled, herd, shortcut]);

  useEffect(() => {
    if (herd === undefined) return;
    return herd.onNavigateThread((target) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      });
    });
  }, [herd, navigate]);

  return null;
}
