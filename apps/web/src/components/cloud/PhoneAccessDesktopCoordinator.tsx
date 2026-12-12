import { useEffect } from "react";

import {
  useCloudLinkStateRefreshInterval,
  usePrimaryCloudLinkState,
} from "../../cloud/primaryCloudLinkState";
import { useClientSettings } from "../../hooks/useSettings";
import { setPhoneAccessState } from "./phoneAccessState";
import { PHONE_ACCESS_COORDINATOR_REFRESH_MS, phoneAccessLinkIntent } from "./useFromPhone.logic";

/**
 * Main window, desktop builds with Alstead Connect only. Tells the desktop app whether Use from
 * your phone is on and whether to keep this computer awake while plugged in; the desktop app
 * holds or releases the keep-awake blocker and reports back.
 */
export function PhoneAccessDesktopCoordinator() {
  const phoneAccess = window.desktopBridge?.phoneAccess;
  const primaryCloudLinkState = usePrimaryCloudLinkState();
  const keepAwake = useClientSettings((settings) => settings.phoneKeepAwake);
  // Re-read on an interval, hidden window included, so turning Use from your phone off on
  // another device releases the hold here without waiting for a reload.
  useCloudLinkStateRefreshInterval(
    primaryCloudLinkState.refreshQuietly,
    PHONE_ACCESS_COORDINATOR_REFRESH_MS,
    { onlyWhileVisible: false },
  );
  // Null while the link state is unread or failed to read: the desktop app keeps what it was
  // last told, so a slow request never lets the computer sleep while it is still linked. Link
  // intent, not tunnel health: a reconnecting tunnel still needs the computer awake.
  const reachable = phoneAccessLinkIntent(primaryCloudLinkState.data);

  useEffect(() => {
    if (phoneAccess === undefined || reachable === null) return;
    let current = true;
    void phoneAccess
      .configure({ reachable, keepAwake })
      .then((state) => {
        if (current) setPhoneAccessState(state);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [keepAwake, phoneAccess, reachable]);

  useEffect(() => phoneAccess?.onStateChange(setPhoneAccessState), [phoneAccess]);

  return null;
}
