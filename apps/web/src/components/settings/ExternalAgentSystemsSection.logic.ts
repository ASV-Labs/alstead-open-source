import { normalizeExternalAgentPublicOrigin, type AuthEnvironmentScope } from "@alstead/contracts";

import { resolveWorkshopMcpUrl } from "./ExternalAgentConnectDialog.logic";

export type ExternalAgentEndpointSource = "saved-origin" | "advertised-https" | "local";

export interface EffectiveExternalAgentEndpoint {
  readonly mcpUrl: string;
  readonly source: ExternalAgentEndpointSource;
  readonly httpsOrigin: string | null;
}

export type ExternalAgentOriginValidation =
  | { readonly valid: true; readonly normalized: string | null }
  | { readonly valid: false; readonly error: string };

export type ExternalAgentAccessLabel = "Read only" | "Read + Run" | "Full access";

export const DEFAULT_MCP_EXEMPT_PATHS: ReadonlyArray<string> = [
  "/mcp",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/mcp/*",
];

const FULL_ACCESS_SCOPES: ReadonlySet<AuthEnvironmentScope> = new Set([
  "settings:write",
  "source-control:write",
  "access:write",
  "environment:maintain",
]);

const RUN_SCOPES: ReadonlySet<AuthEnvironmentScope> = new Set([
  "orchestration:operate",
  "terminal:operate",
  "filesystem:write",
]);

export function resolveEffectiveExternalAgentEndpoint(input: {
  readonly savedPublicOrigin: string | null | undefined;
  readonly advertisedHttpsBaseUrl: string | null | undefined;
  readonly fallbackBaseUrl: string | null | undefined;
}): EffectiveExternalAgentEndpoint {
  const normalizedSavedOrigin =
    input.savedPublicOrigin != null
      ? normalizeExternalAgentPublicOrigin(input.savedPublicOrigin)
      : null;
  if (normalizedSavedOrigin !== null) {
    return {
      mcpUrl: resolveWorkshopMcpUrl(normalizedSavedOrigin),
      source: "saved-origin",
      httpsOrigin: normalizedSavedOrigin,
    };
  }

  const trimmedAdvertised = input.advertisedHttpsBaseUrl?.trim();
  if (trimmedAdvertised && trimmedAdvertised.toLowerCase().startsWith("https://")) {
    return {
      mcpUrl: resolveWorkshopMcpUrl(trimmedAdvertised),
      source: "advertised-https",
      httpsOrigin: normalizeExternalAgentPublicOrigin(trimmedAdvertised),
    };
  }

  const fallback = input.fallbackBaseUrl?.trim() || null;
  return {
    mcpUrl: resolveWorkshopMcpUrl(fallback),
    source: "local",
    httpsOrigin: fallback ? normalizeExternalAgentPublicOrigin(fallback) : null,
  };
}

export function validateExternalAgentPublicOriginInput(raw: string): ExternalAgentOriginValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, normalized: null };
  }
  const normalized = normalizeExternalAgentPublicOrigin(trimmed);
  if (normalized === null) {
    return {
      valid: false,
      error:
        "Enter a valid https:// origin with no path, query, fragment, or credentials (for example, https://workshop.yourdomain.com).",
    };
  }
  return { valid: true, normalized };
}

export function resolveReachabilityTestOrigin(input: {
  readonly draftOrigin: string | null;
  readonly savedPublicOrigin: string | null | undefined;
  readonly advertisedHttpsOrigin: string | null | undefined;
}): string | null {
  if (input.draftOrigin !== null) {
    const trimmed = input.draftOrigin.trim();
    if (trimmed.length > 0) {
      return normalizeExternalAgentPublicOrigin(trimmed);
    }
    return input.advertisedHttpsOrigin
      ? normalizeExternalAgentPublicOrigin(input.advertisedHttpsOrigin)
      : null;
  }

  const normalizedSaved = input.savedPublicOrigin
    ? normalizeExternalAgentPublicOrigin(input.savedPublicOrigin)
    : null;
  if (normalizedSaved !== null) {
    return normalizedSaved;
  }

  return input.advertisedHttpsOrigin
    ? normalizeExternalAgentPublicOrigin(input.advertisedHttpsOrigin)
    : null;
}

export function filterExternalAgentSessions<T extends { readonly subject: string }>(
  sessions: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return sessions.filter((session) => session.subject === "mcp-client");
}

export function formatExternalAgentAccessLabel(
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): ExternalAgentAccessLabel {
  if (scopes.some((scope) => FULL_ACCESS_SCOPES.has(scope))) {
    return "Full access";
  }
  if (scopes.some((scope) => RUN_SCOPES.has(scope))) {
    return "Read + Run";
  }
  return "Read only";
}

export function externalAgentAccessBadgeVariant(
  label: ExternalAgentAccessLabel,
): "secondary" | "info" | "warning" {
  switch (label) {
    case "Full access":
      return "warning";
    case "Read + Run":
      return "info";
    case "Read only":
      return "secondary";
  }
}

export function formatReachabilityRequestError(error: unknown): string {
  if (error !== null && typeof error === "object" && "cause" in error) {
    const cause = (error as { readonly cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.trim().length > 0) {
      return cause.message;
    }
    if (
      cause !== null &&
      typeof cause === "object" &&
      "detail" in cause &&
      typeof (cause as { readonly detail?: unknown }).detail === "string"
    ) {
      const detail = (cause as { readonly detail: string }).detail.trim();
      if (detail.length > 0) return detail;
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Could not test reachability for that origin.";
}
