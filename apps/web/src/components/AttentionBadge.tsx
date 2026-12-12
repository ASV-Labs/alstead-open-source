import { useEffect } from "react";

import { useThreadShells } from "../state/entities";
import { setNotificationBadge } from "../threadNotifications";
import { countAttentionThreads } from "./Sidebar.logic";

/**
 * Keeps the dock, taskbar and favicon badge equal to the number of threads
 * waiting on the user, across every connected environment. The desktop shows
 * the number only while no Workshop window is focused, so the count is sent
 * again whenever the window loses focus.
 */
export function AttentionBadge() {
  const threads = useThreadShells();
  const count = countAttentionThreads(threads);

  useEffect(() => {
    setNotificationBadge(count);
    const resend = () => setNotificationBadge(count);
    window.addEventListener("blur", resend);
    return () => window.removeEventListener("blur", resend);
  }, [count]);

  useEffect(() => () => setNotificationBadge(0), []);

  return null;
}
