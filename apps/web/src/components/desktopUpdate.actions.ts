import type { DesktopBridge } from "@t3tools/contracts";

import {
  getDesktopUpdateActionError,
  shouldToastDesktopUpdateActionResult,
} from "./desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "./desktopUpdate.toast";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Downloads this app's update. Resolves true when it is ready to install;
    failures toast and resolve false. */
export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  { notifyDownloaded }: { readonly notifyDownloaded: boolean },
): Promise<boolean> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (actionError) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not download update",
          description: actionError,
        }),
      );
    }
    return result.completed;
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not start update download",
        description: error instanceof Error ? error.message : "An unexpected error occurred.",
      }),
    );
    return false;
  }
}

/** Installs this app's downloaded update, which relaunches the app.
    Failures toast. A refused install (the download is not marked ready yet)
    leaves the restart to the user. */
export async function installLocalUpdate(bridge: DesktopBridge): Promise<void> {
  try {
    const result = await bridge.installUpdate();
    if (!result.accepted) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
      return;
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (!actionError) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not install update",
        description: actionError,
      }),
    );
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not install update",
        description: error instanceof Error ? error.message : "An unexpected error occurred.",
      }),
    );
  }
}
