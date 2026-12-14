import { SECURITY_SCAN_WS_METHODS, type SecurityScanPolicy } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  MAX_CUSTOM_SECURITY_KEYWORDS,
  normalizeCustomSecurityKeywords,
} from "@t3tools/shared/securityScan";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

export { MAX_CUSTOM_SECURITY_KEYWORDS };

export const MAX_CUSTOM_SECURITY_KEYWORD_LENGTH = 120;

export function sanitizeSecurityScanWatchlist(keywords?: readonly string[]): string[] {
  if (!keywords || keywords.length === 0) return [];
  return normalizeCustomSecurityKeywords(
    keywords.map((keyword) =>
      typeof keyword === "string"
        ? keyword.trim().slice(0, MAX_CUSTOM_SECURITY_KEYWORD_LENGTH)
        : "",
    ),
  );
}

export interface SecurityScanPreferences {
  readonly policy: SecurityScanPolicy;
  readonly includePatchline: boolean;
  readonly includeBuiltInDictionary: boolean;
  readonly customKeywords: readonly string[];
}

const STORAGE_KEY = "alstead:security-scan-prefs:v1";

const DEFAULT_PREFS: SecurityScanPreferences = {
  policy: "block-high",
  includePatchline: false,
  includeBuiltInDictionary: true,
  customKeywords: [],
};

const listeners = new Set<() => void>();
let cachedPrefs: SecurityScanPreferences | null = null;

function readPrefsFromStorage(): SecurityScanPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<SecurityScanPreferences>;
    const policy: SecurityScanPolicy =
      parsed.policy === "block-high" || parsed.policy === "warn" || parsed.policy === "off"
        ? parsed.policy
        : DEFAULT_PREFS.policy;
    const includePatchline =
      typeof parsed.includePatchline === "boolean"
        ? parsed.includePatchline
        : DEFAULT_PREFS.includePatchline;
    const includeBuiltInDictionary =
      typeof parsed.includeBuiltInDictionary === "boolean"
        ? parsed.includeBuiltInDictionary
        : DEFAULT_PREFS.includeBuiltInDictionary;
    const customKeywords = Array.isArray(parsed.customKeywords)
      ? sanitizeSecurityScanWatchlist(parsed.customKeywords)
      : DEFAULT_PREFS.customKeywords;
    return { policy, includePatchline, includeBuiltInDictionary, customKeywords };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function getSecurityScanPreferences(): SecurityScanPreferences {
  if (cachedPrefs === null) {
    cachedPrefs = readPrefsFromStorage();
  }
  return cachedPrefs;
}

export function updateSecurityScanPreferences(
  patch: Partial<SecurityScanPreferences>,
): SecurityScanPreferences {
  const current = getSecurityScanPreferences();
  const next: SecurityScanPreferences = {
    ...current,
    ...patch,
    ...(patch.customKeywords !== undefined
      ? { customKeywords: sanitizeSecurityScanWatchlist(patch.customKeywords) }
      : {}),
  };
  cachedPrefs = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota/storage failures in restricted environments.
    }
  }
  for (const listener of listeners) {
    listener();
  }
  return next;
}

export function addCustomSecurityKeywords(rawInput: string): SecurityScanPreferences {
  const additions = rawInput
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
  if (additions.length === 0) {
    return getSecurityScanPreferences();
  }
  const current = getSecurityScanPreferences();
  return updateSecurityScanPreferences({
    customKeywords: [...current.customKeywords, ...additions],
  });
}

export function removeCustomSecurityKeyword(keyword: string): SecurityScanPreferences {
  const target = keyword.trim().toLowerCase();
  const current = getSecurityScanPreferences();
  return updateSecurityScanPreferences({
    customKeywords: current.customKeywords.filter((item) => item.toLowerCase() !== target),
  });
}

/**
 * Hydrates the local Custom Watchlist from `ServerSettings.securityScanWatchlist`
 * when the browser has no local watchlist terms configured yet (fresh browser).
 */
export function hydrateSecurityScanWatchlistFromServer(
  serverWatchlist: readonly string[],
): SecurityScanPreferences | null {
  const sanitized = sanitizeSecurityScanWatchlist(serverWatchlist);
  if (sanitized.length === 0) return null;
  const current = getSecurityScanPreferences();
  if (current.customKeywords.length > 0) return null;
  return updateSecurityScanPreferences({ customKeywords: sanitized });
}

/** Clears the in-memory preferences cache (for tests simulating a fresh browser). */
export function resetSecurityScanPreferencesCacheForTest(): void {
  cachedPrefs = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSecurityScanPreferences(): SecurityScanPreferences {
  return useSyncExternalStore(subscribe, getSecurityScanPreferences, () => DEFAULT_PREFS);
}

export const securityScanRunCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "security-scan:run",
  tag: SECURITY_SCAN_WS_METHODS.securityScanRun,
});

export const securityScanUnstageAndIgnoreCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "security-scan:unstage-and-ignore",
    tag: SECURITY_SCAN_WS_METHODS.securityScanUnstageAndIgnore,
  },
);

export const securityScanAllowlistFindingCommand = createEnvironmentRpcCommand(
  connectionAtomRuntime,
  {
    label: "security-scan:allowlist-finding",
    tag: SECURITY_SCAN_WS_METHODS.securityScanAllowlistFinding,
  },
);
