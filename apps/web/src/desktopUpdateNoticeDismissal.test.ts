import { beforeEach, describe, expect, it } from "vite-plus/test";

import { removeLocalStorageItem } from "./hooks/useLocalStorage";
import {
  DESKTOP_UPDATE_NOTICE_DISMISSAL_STORAGE_KEY,
  dismissDesktopUpdateNotice,
  isDesktopUpdateNoticeDismissed,
} from "./desktopUpdateNoticeDismissal";

describe("desktopUpdateNoticeDismissal", () => {
  beforeEach(() => {
    removeLocalStorageItem(DESKTOP_UPDATE_NOTICE_DISMISSAL_STORAGE_KEY);
  });

  it("silences only the dismissed version, so the next release is announced again", () => {
    expect(isDesktopUpdateNoticeDismissed("1.0.9")).toBe(false);

    dismissDesktopUpdateNotice("1.0.9");

    expect(isDesktopUpdateNoticeDismissed("1.0.9")).toBe(true);
    expect(isDesktopUpdateNoticeDismissed("1.0.10")).toBe(false);
  });
});
