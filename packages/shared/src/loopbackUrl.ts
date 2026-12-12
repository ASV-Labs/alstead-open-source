/**
 * Shared strict loopback URL validation for $0 local-only inference, scoring,
 * benchmarking, and Morning Desk Brief synthesis.
 *
 * Security invariants:
 * - Only `http:` and `https:` schemes are accepted.
 * - Embedded credentials (`user:pass@host`, `user@host`) are rejected.
 * - Query strings and fragments (`?`, `#`) are rejected by default to prevent URL smuggling.
 * - Only canonical loopback hosts are accepted: `localhost`, IPv4 `127.0.0.0/8`, and IPv6 `::1`.
 * - IPv4-mapped IPv6 addresses (e.g. `[::ffff:169.254.169.254]`, `[::ffff:127.0.0.1]`),
 *   unspecified addresses (`0.0.0.0`, `[::]`), link-local metadata IPs, LAN IPs, and public hosts
 *   are all rejected.
 *
 * Zero external dependencies so both `apps/server` and standalone Node 24 CLI scripts
 * (`scripts/benchmark-local-models.ts`) share this single validator.
 *
 * @module shared/loopbackUrl
 */

const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export interface StrictLoopbackUrlOptions {
  /** Permit query string (`?a=b`) or hash (`#frag`). Defaults to `false`. */
  readonly allowSearchOrHash?: boolean;
}

export type LoopbackValidationFailureReason =
  | "invalid_url"
  | "invalid_protocol"
  | "credentials_forbidden"
  | "query_or_hash_forbidden"
  | "non_loopback_host";

export type LoopbackUrlValidationResult =
  | { readonly ok: true; readonly url: URL }
  | {
      readonly ok: false;
      readonly reason: LoopbackValidationFailureReason;
      readonly message: string;
    };

/** Returns true strictly for canonical loopback hostnames (`localhost`, `127.0.0.0/8`, `::1`). */
export function isStrictLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase();
  if (host === "" || host.includes("::ffff:")) {
    return false;
  }
  if (host === "localhost" || host === "::1" || host === "[::1]") {
    return true;
  }
  return IPV4_LOOPBACK_PATTERN.test(host);
}

/** Validates a URL as strict credential-free HTTP(S) loopback and returns a structured result. */
export function validateStrictLoopbackUrl(
  rawUrl: string,
  options: StrictLoopbackUrlOptions = {},
): LoopbackUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    return { ok: false, reason: "invalid_url", message: "URL must not be empty." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_url", message: "Value is not a valid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: "invalid_protocol",
      message: `Refused non-HTTP(S) protocol: ${parsed.protocol}`,
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      reason: "credentials_forbidden",
      message: "Refused URL containing embedded credentials.",
    };
  }
  if (options.allowSearchOrHash !== true && (parsed.search !== "" || parsed.hash !== "")) {
    return {
      ok: false,
      reason: "query_or_hash_forbidden",
      message: "Refused URL containing query string or hash fragment.",
    };
  }
  if (!isStrictLoopbackHostname(parsed.hostname)) {
    return {
      ok: false,
      reason: "non_loopback_host",
      message: `Refused non-loopback host "${parsed.hostname}" — strictly loopback-only ($0 guarantee).`,
    };
  }
  return { ok: true, url: parsed };
}

/** Returns parsed `URL` when strictly loopback, or `null` otherwise. */
export function parseStrictLoopbackUrl(
  rawUrl: string,
  options: StrictLoopbackUrlOptions = {},
): URL | null {
  const result = validateStrictLoopbackUrl(rawUrl, options);
  return result.ok ? result.url : null;
}

/** Returns `true` strictly for credential-free HTTP(S) loopback URLs. */
export function isStrictLoopbackUrl(
  rawUrl: string,
  options: StrictLoopbackUrlOptions = {},
): boolean {
  return validateStrictLoopbackUrl(rawUrl, options).ok;
}

/** Validates and returns the parsed `URL`, throwing an `Error` if not strictly loopback. */
export function assertStrictLoopbackUrl(
  rawUrl: string,
  options: StrictLoopbackUrlOptions = {},
): URL {
  const result = validateStrictLoopbackUrl(rawUrl, options);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.url;
}

/**
 * Returns `true` when a `fetch(..., { redirect: "error" })` rejection indicates an HTTP redirect
 * was blocked (handling Node.js/undici `TypeError("fetch failed", { cause: Error("unexpected redirect") })`).
 */
export function isRedirectFetchError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string" && /redirect/i.test(current)) {
      return true;
    }
    if (typeof current === "object") {
      const record = current as { readonly message?: unknown; readonly cause?: unknown };
      if (typeof record.message === "string" && /redirect/i.test(record.message)) {
        return true;
      }
      current = record.cause;
      continue;
    }
    break;
  }
  return false;
}
