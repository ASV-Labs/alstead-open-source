/**
 * The Expo dev client launches the app via
 * <scheme>://expo-development-client/?url=<packager> — that URL addresses
 * the launcher, not app navigation. Without this filter it falls through
 * to the NotFound wildcard route on every dev launch.
 * expo-sharing uses a private lifecycle URL only to wake the app. The
 * persisted share inbox in App.tsx owns navigation once the payload is durable.
 * A scheme-only URL, as sent by iOS dictation keyboards returning to the app,
 * only wakes the app and must not reset navigation to Home.
 * The Sign in with Alstead redirect (`<scheme>://auth/callback?code=…`) belongs
 * to the browser session that started it. iOS hands it straight back to that
 * session, but Android delivers it to the app as an ordinary link, which would
 * otherwise land on the NotFound route.
 */
export function shouldHandleAppLink(url: string): boolean {
  return (
    !url.includes("expo-development-client") &&
    !url.includes("://expo-sharing") &&
    !/^(alstead|haven)(-dev|-preview)?:\/*$/.test(url) &&
    !/^alstead(-dev|-preview)?:\/\/auth\/callback(?:[?#]|$)/.test(url)
  );
}

// Paths whose screens moved. Saved `haven://` and `alstead://` links still use them.
const MOVED_APP_PATHS: Readonly<Record<string, string>> = {
  // Environments live in Settings, the one place to add, check, rename, and remove them.
  connections: "settings/environments",
  "connections/new": "settings/environment-new",
};

/** Rewrites a moved path to where its screen lives now, keeping the query. */
export function redirectMovedAppPath(path: string): string {
  const match = /^(\/?)([^?#]*?)\/?([?#].*)?$/.exec(path);
  const target = match ? MOVED_APP_PATHS[match[2] ?? ""] : undefined;
  return match && target !== undefined ? `${match[1]}${target}${match[3] ?? ""}` : path;
}
