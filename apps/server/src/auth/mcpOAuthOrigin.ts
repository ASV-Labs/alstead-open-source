import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SAFE_AUTHORITY_HEADER_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/;

export interface McpOAuthRequestUrlOptions {
  readonly allowedOrigins?: ReadonlyArray<string>;
}

export interface McpOAuthUrls {
  readonly issuer: string;
  readonly resource: string;
}

const parseConfiguredAllowedOrigins = (explicit?: ReadonlyArray<string>): ReadonlySet<string> => {
  const rawList =
    explicit ??
    (process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  const allowed = new Set<string>();
  for (const entry of rawList) {
    try {
      const parsed = new URL(entry);
      if (parsed.protocol === "https:" && parsed.username === "" && parsed.password === "") {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return allowed;
};

const isValidOAuthRequestOrigin = (
  url: URL,
  rawHostHeader: string | undefined,
  rawForwardedHostHeader: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean => {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (rawHostHeader !== undefined) {
    const trimmedHost = rawHostHeader.trim();
    if (trimmedHost.length === 0 || !SAFE_AUTHORITY_HEADER_PATTERN.test(trimmedHost)) {
      return false;
    }
  }
  if (rawForwardedHostHeader !== undefined) {
    const trimmedForwarded = rawForwardedHostHeader.trim();
    if (
      trimmedForwarded.length === 0 ||
      !SAFE_AUTHORITY_HEADER_PATTERN.test(trimmedForwarded) ||
      (rawHostHeader !== undefined &&
        trimmedForwarded.toLowerCase() !== rawHostHeader.trim().toLowerCase())
    ) {
      return false;
    }
  }
  const hostname = url.hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(hostname)) {
    return true;
  }
  if (url.protocol !== "https:") return false;
  // Never trust arbitrary Host / X-Forwarded-Proto headers, including wildcard
  // `*.ts.net` hostnames. Non-loopback origins (including a host's Tailscale
  // MagicDNS origin) must be explicitly allowlisted via `allowedOrigins` /
  // `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS`.
  return allowedOrigins.has(url.origin.toLowerCase());
};

/**
 * Validated origin for an incoming HTTP request. Only loopback origins or
 * explicitly configured HTTPS origins (via `options.allowedOrigins` or
 * `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS`) are accepted; arbitrary `Host` spoofing
 * (including unconfigured `*.ts.net` hosts) falls back safely to `http://localhost`.
 */
export const validatedRequestOrigin = (
  request: HttpServerRequest.HttpServerRequest,
  options?: McpOAuthRequestUrlOptions,
): string => {
  const rawHost = request.headers.host;
  const rawForwardedHost = request.headers["x-forwarded-host"];
  const allowedOrigins = parseConfiguredAllowedOrigins(options?.allowedOrigins);
  return Option.match(HttpServerRequest.toURL(request), {
    onNone: () => "http://localhost",
    onSome: (url) =>
      isValidOAuthRequestOrigin(url, rawHost, rawForwardedHost, allowedOrigins)
        ? url.origin
        : "http://localhost",
  });
};
