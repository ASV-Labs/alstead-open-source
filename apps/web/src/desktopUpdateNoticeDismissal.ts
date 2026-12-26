import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";

export const DESKTOP_UPDATE_NOTICE_DISMISSAL_STORAGE_KEY =
  "alstead:desktop-update-notice-dismissal:v1";

const DesktopUpdateNoticeDismissalSchema = Schema.Struct({
  version: Schema.String,
});

/**
 * Closing the update notice silences it for that version only. The next release announces itself
 * again, and the sidebar update button keeps offering the dismissed one.
 */
export function isDesktopUpdateNoticeDismissed(version: string): boolean {
  try {
    return (
      getLocalStorageItem(
        DESKTOP_UPDATE_NOTICE_DISMISSAL_STORAGE_KEY,
        DesktopUpdateNoticeDismissalSchema,
      )?.version === version
    );
  } catch (error) {
    console.error("Could not read the update notice dismissal.", error);
    return false;
  }
}

export function dismissDesktopUpdateNotice(version: string): void {
  try {
    setLocalStorageItem(
      DESKTOP_UPDATE_NOTICE_DISMISSAL_STORAGE_KEY,
      { version },
      DesktopUpdateNoticeDismissalSchema,
    );
  } catch (error) {
    console.error("Could not save the update notice dismissal.", error);
  }
}
