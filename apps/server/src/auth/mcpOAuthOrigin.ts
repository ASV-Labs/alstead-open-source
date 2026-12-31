import { normalizeExternalAgentPublicOrigin } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SAFE_AUTHORITY_HEADER_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/;

export interface McpOAuthRequestUrlOptions {
  readonly allowedOrigins?: ReadonlyArray<string>;
}

export interface McpOAuthUrls {
  readonly issuer: string;
  readonly resource: string;
}

const envAllowedOrigins = (): ReadonlyArray<string> =>
  (process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const parseConfiguredAllowedOrigins = (explicit?: ReadonlyArray<string>): ReadonlySet<string> => {
  const rawList = explicit ?? envAllowedOrigins();
  const allowed = new Set<string>();
  for (const entry of rawList) {
    const normalized = normalizeExternalAgentPublicOrigin(entry);
    if (normalized !== null) {
      allowed.add(normalized);
    }
  }
  return allowed;
};

/**
 * Resolves the effective OAuth origin allowlist by merging:
 * - `process.env.ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS`, and
 * - `serverSettings.externalAgentPublicOrigin` when `ServerSettingsService` is
 *   available in the runtime context (or explicitly supplied from layer build).
 *
 * Reads dynamically per request so updating Settings takes effect immediately
 * without restarting the server.
 */
export const resolveAllowedOAuthOrigins = (
  serverSettingsOption?: Option.Option<ServerSettings.ServerSettingsService["Service"]>,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const origins: Array<string> = [...envAllowedOrigins()];
    const settingsService =
      serverSettingsOption ?? (yield* Effect.serviceOption(ServerSettings.ServerSettingsService));
    if (Option.isSome(settingsService)) {
      const configuredOrigin = yield* settingsService.value.getSettings.pipe(
        Effect.map((settings) => settings.externalAgentPublicOrigin),
        Effect.orElseSucceed(() => null),
      );
      if (configuredOrigin !== null) {
        origins.push(configuredOrigin);
      }
    }
    return origins;
  });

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
  // MagicDNS origin) must be explicitly allowlisted via `allowedOrigins`,
  // `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS`, or `ServerSettings.externalAgentPublicOrigin`.
  return allowedOrigins.has(url.origin.toLowerCase());
};

/**
 * Validated origin for an incoming HTTP request. Only loopback origins or
 * explicitly configured HTTPS origins (via `options.allowedOrigins`,
 * `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS`, or `ServerSettings.externalAgentPublicOrigin`)
 * are accepted; arbitrary `Host` spoofing (including unconfigured `*.ts.net` hosts)
 * falls back safely to `http://localhost`.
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

/**
 * Dynamic variant of `validatedRequestOrigin` that merges both
 * `ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS` and the live `externalAgentPublicOrigin`
 * from `ServerSettingsService` when available.
 */
export const resolveValidatedRequestOrigin = (
  request: HttpServerRequest.HttpServerRequest,
  serverSettingsOption?: Option.Option<ServerSettings.ServerSettingsService["Service"]>,
): Effect.Effect<string> =>
  resolveAllowedOAuthOrigins(serverSettingsOption).pipe(
    Effect.map((allowedOrigins) => validatedRequestOrigin(request, { allowedOrigins })),
  );
