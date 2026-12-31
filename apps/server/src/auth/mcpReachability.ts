// @effect-diagnostics nodeBuiltinImport:off globalFetch:off preferSchemaOverJson:off
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import {
  type AuthCheckMcpReachabilityResult,
  normalizeExternalAgentPublicOrigin,
} from "@alstead/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_BODY_BYTES = 16 * 1024;
const PROBE_PATH = "/.well-known/oauth-protected-resource/mcp";
const MCP_OAUTH_EXEMPT_PATHS = [
  "/mcp",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/mcp/*",
] as const;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface DnsLookupEntry {
  readonly address: string;
  readonly family: number;
}

export interface PinnedProbeRequest {
  readonly address: string;
  readonly family: 4 | 6;
  readonly hostname: string;
  readonly hostHeader: string;
  readonly port: number;
  readonly path: string;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly isIpLiteral: boolean;
}

export interface PinnedProbeResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

export interface McpReachabilityDeps {
  readonly dnsLookup?: (hostname: string) => Promise<ReadonlyArray<DnsLookupEntry>>;
  readonly fetchImpl?: typeof fetch;
  readonly pinnedProbeImpl?: (request: PinnedProbeRequest) => Promise<PinnedProbeResponse>;
}

export class McpReachabilityProbeDeps extends Context.Service<
  McpReachabilityProbeDeps,
  McpReachabilityDeps
>()("@alstead/server/auth/mcpReachability/McpReachabilityProbeDeps") {}

export class McpReachabilityInvalidOriginError extends Schema.TaggedError<McpReachabilityInvalidOriginError>()(
  "McpReachabilityInvalidOriginError",
  {
    message: Schema.String,
  },
) {}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true;
  }
  // 0.0.0.0/8 (unspecified / current network)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC 1918 private)
  if (a === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918 private)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1 documentation)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.88.99.0/24 (6to4 relay anycast, deprecated)
  if (a === 192 && b === 88 && c === 99) return true;
  // 192.168.0.0/16 (RFC 1918 private)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2 documentation)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3 documentation)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved), 255.255.255.255 (broadcast)
  if (a >= 224) return true;
  return false;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Groups(raw: string): Uint16Array | null {
  let addr = raw;
  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1).
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColonIndex = addr.indexOf("::");
  let leftParts: ReadonlyArray<string>;
  let rightParts: ReadonlyArray<string>;
  if (doubleColonIndex !== -1) {
    // Only one :: compression is valid in IPv6.
    if (addr.indexOf("::", doubleColonIndex + 2) !== -1) return null;
    const left = addr.slice(0, doubleColonIndex);
    const right = addr.slice(doubleColonIndex + 2);
    leftParts = left.length === 0 ? [] : left.split(":");
    rightParts = right.length === 0 ? [] : right.split(":");
    if (leftParts.length + rightParts.length > 7) return null;
  } else {
    leftParts = addr.split(":");
    rightParts = [];
    if (leftParts.length !== 8) return null;
  }

  const groups = new Uint16Array(8);
  const parseGroup = (token: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    return Number.parseInt(token, 16);
  };

  for (let i = 0; i < leftParts.length; i += 1) {
    const value = parseGroup(leftParts[i]!);
    if (value === null) return null;
    groups[i] = value;
  }
  const rightOffset = 8 - rightParts.length;
  for (let i = 0; i < rightParts.length; i += 1) {
    const value = parseGroup(rightParts[i]!);
    if (value === null) return null;
    groups[rightOffset + i] = value;
  }
  return groups;
}

/**
 * Returns true if the IPv4 or IPv6 address belongs to a loopback, private,
 * link-local / cloud metadata, CGNAT, unspecified, special-use, multicast,
 * reserved, or IPv4-mapped/translated private range. Fails closed on parse error.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const withoutBrackets = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const zoneIndex = withoutBrackets.indexOf("%");
  const ip = zoneIndex === -1 ? withoutBrackets : withoutBrackets.slice(0, zoneIndex);

  if (NodeNet.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    return octets === null ? true : isBlockedIpv4Octets(...octets);
  }

  if (NodeNet.isIPv6(ip)) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const g0 = g[0]!;
    const g1 = g[1]!;
    const g2 = g[2]!;
    const g3 = g[3]!;
    const g4 = g[4]!;
    const g5 = g[5]!;
    const g6 = g[6]!;
    const g7 = g[7]!;

    const firstFourZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    const firstFiveZero = firstFourZero && g4 === 0;
    // Unspecified (::) and loopback (::1)
    if (firstFiveZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // Discard-Only (100::/64, RFC 6666)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // Teredo (2001:0000::/32, RFC 4380)
    if (g0 === 0x2001 && g1 === 0x0000) return true;
    // Benchmarking (2001:2::/48, RFC 5180)
    if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return true;
    // Documentation (2001:db8::/32, RFC 3849)
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    // Unique local addresses (fc00::/7)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    // Multicast (ff00::/8)
    if ((g0 & 0xff00) === 0xff00) return true;
    // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
    if (firstFourZero && g4 === 0xffff && g5 === 0) return true;
    // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96)
    if (firstFiveZero && (g5 === 0xffff || g5 === 0)) {
      return isBlockedIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
    }
    // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    // NAT64 well-known prefix (64:ff9b::/96, RFC 6052)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
    }
    // 6to4 (2002::/16) embeds IPv4 in g1..g2
    if (g0 === 0x2002) {
      return isBlockedIpv4Octets((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
    }
    return false;
  }

  return true;
}

function isBlockedHostname(bareHost: string): boolean {
  const normalized = bareHost.trim().toLowerCase().replace(/\.+$/u, "");
  if (normalized.length === 0) return true;
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (NodeNet.isIP(normalized) !== 0) {
    return isBlockedIpAddress(normalized);
  }
  return false;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  let finished = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort connection cleanup.
  }
}

function shouldReadProbeBody(status: number): boolean {
  return status === 200 || status === 401 || status === 403;
}

/**
 * Performs an HTTPS GET pinned directly to an already-validated IP address so
 * DNS rebinding between validation and connection (TOCTOU) is impossible.
 * Never follows redirects, enforces TLS verification against `hostname`,
 * applies a strict wall-clock deadline, and destroys the response stream once
 * `maxBodyBytes` is reached.
 */
function pinnedHttpsProbe(request: PinnedProbeRequest): Promise<PinnedProbeResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishSuccess = (response: PinnedProbeResponse) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const finishError = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req = NodeHttps.request(
      {
        host: request.address,
        family: request.family,
        port: request.port,
        path: request.path,
        method: "GET",
        rejectUnauthorized: true,
        ...(request.isIpLiteral ? {} : { servername: request.hostname }),
        headers: {
          host: request.hostHeader,
          accept: "application/json",
        },
        timeout: request.timeoutMs,
        signal: AbortSignal.timeout(request.timeoutMs),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) {
              headers.append(name, entry);
            }
          } else {
            headers.set(name, value);
          }
        }

        res.on("error", (error) => {
          finishError(error);
        });

        if (!shouldReadProbeBody(status)) {
          finishSuccess({ status, headers, body: "" });
          res.destroy();
          return;
        }

        const chunks: Array<Buffer> = [];
        let total = 0;

        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          const remaining = request.maxBodyBytes - total;
          if (buffer.byteLength < remaining) {
            chunks.push(buffer);
            total += buffer.byteLength;
            return;
          }
          if (remaining > 0) {
            chunks.push(buffer.subarray(0, remaining));
            total += remaining;
          }
          finishSuccess({
            status,
            headers,
            body: Buffer.concat(chunks, total).toString("utf8"),
          });
          res.destroy();
        });

        res.on("end", () => {
          finishSuccess({
            status,
            headers,
            body: Buffer.concat(chunks, total).toString("utf8"),
          });
        });

        res.on("close", () => {
          if (!settled) {
            finishError(new Error("Response stream closed prematurely."));
          }
        });
      },
    );

    req.on("timeout", () => {
      const err = new Error("Request timed out");
      err.name = "TimeoutError";
      req.destroy(err);
    });

    req.on("error", (error) => {
      finishError(error);
    });

    req.end();
  });
}

function hasProxyOrAccessIndicators(
  headers: Headers,
  bodySnippet: string,
): {
  readonly blocked: boolean;
  readonly isCloudflareAccess: boolean;
} {
  let isCloudflareAccess = false;
  let blocked = false;

  for (const [rawName, rawValue] of headers.entries()) {
    const name = rawName.toLowerCase();
    const value = rawValue.toLowerCase();
    if (name.startsWith("cf-access") || value.includes("cloudflareaccess.com")) {
      isCloudflareAccess = true;
      blocked = true;
    } else if (
      name === "cf-mitigated" ||
      name.startsWith("x-authentik") ||
      name.startsWith("x-authelia") ||
      name.startsWith("x-oauth2-proxy") ||
      name.startsWith("x-amzn-oidc")
    ) {
      blocked = true;
    } else if (name === "www-authenticate" && value.length > 0) {
      blocked = true;
    } else if (name === "server" && value.includes("cloudflare")) {
      blocked = true;
    }
  }

  const lowerBody = bodySnippet.toLowerCase();
  if (lowerBody.includes("cloudflareaccess.com") || lowerBody.includes("cloudflare access")) {
    isCloudflareAccess = true;
    blocked = true;
  }

  return { blocked, isCloudflareAccess };
}

type WorkshopMetadataClassification = "ready" | "origin-mismatch" | "not-workshop";

function classifyWorkshopOAuthMetadata(
  rawBody: string,
  normalizedOrigin: string,
): WorkshopMetadataClassification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return "not-workshop";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "not-workshop";
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.resource !== "string" || !record.resource.toLowerCase().endsWith("/mcp")) {
    return "not-workshop";
  }
  if (
    !Array.isArray(record.authorization_servers) ||
    record.authorization_servers.length === 0 ||
    !record.authorization_servers.every(
      (server) => typeof server === "string" && server.trim().length > 0,
    )
  ) {
    return "not-workshop";
  }

  const expectedResource = `${normalizedOrigin}/mcp`;
  const resourceMatches = record.resource.toLowerCase() === expectedResource;
  const issuerMatches = record.authorization_servers.some(
    (server) => typeof server === "string" && server.toLowerCase() === normalizedOrigin,
  );
  return resourceMatches && issuerMatches ? "ready" : "origin-mismatch";
}

function safeNetworkErrorDetail(error: unknown): string {
  const err = error instanceof Error ? error : null;
  const cause =
    err && "cause" in err && err.cause instanceof Error
      ? err.cause
      : (err as (Error & { readonly code?: unknown }) | null);
  const code =
    cause && "code" in cause && typeof cause.code === "string"
      ? cause.code
      : err && "code" in err && typeof err.code === "string"
        ? err.code
        : "";
  const name = err?.name ?? "";

  if (name === "TimeoutError" || name === "AbortError" || code === "UND_ERR_CONNECT_TIMEOUT") {
    return "Timed out after 5 seconds trying to reach the origin.";
  }
  if (
    code.startsWith("ERR_TLS") ||
    code.startsWith("CERT_") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID"
  ) {
    return "TLS handshake failed when connecting to the origin. Check that the HTTPS certificate is valid.";
  }
  return "Could not connect to the origin. Check that your tunnel or reverse proxy is running and reachable.";
}

function classifyProbeResponse(
  response: PinnedProbeResponse,
  normalizedOrigin: string,
  checkedUrl: string,
): AuthCheckMcpReachabilityResult {
  const { status, headers, body } = response;

  if (REDIRECT_STATUSES.has(status)) {
    const location = (headers.get("location") ?? "").toLowerCase();
    const indicators = hasProxyOrAccessIndicators(headers, location);
    return {
      status: "blocked-by-proxy",
      checkedUrl,
      httpStatus: status,
      detail:
        indicators.isCloudflareAccess || location.includes("cloudflareaccess.com")
          ? "Cloudflare Access redirected MCP OAuth discovery to a sign-in page. Add a Bypass policy for the MCP and OAuth paths."
          : "A reverse proxy or SSO gateway redirected MCP OAuth discovery instead of forwarding it to Workshop. Exempt the MCP and OAuth paths from proxy authentication.",
      exemptPaths: [...MCP_OAUTH_EXEMPT_PATHS],
    };
  }

  if (status === 401 || status === 403) {
    const indicators = hasProxyOrAccessIndicators(headers, body);
    if (indicators.blocked) {
      return {
        status: "blocked-by-proxy",
        checkedUrl,
        httpStatus: status,
        detail: indicators.isCloudflareAccess
          ? "Cloudflare Access blocked MCP OAuth discovery. Add a Bypass policy for the MCP and OAuth paths."
          : `A reverse proxy or authentication gateway returned HTTP ${status} for MCP OAuth discovery. Exempt the MCP and OAuth paths from proxy authentication.`,
        exemptPaths: [...MCP_OAUTH_EXEMPT_PATHS],
      };
    }
    return {
      status: "wrong-target",
      checkedUrl,
      httpStatus: status,
      detail: `The origin returned HTTP ${status} for Workshop MCP OAuth discovery. Verify that this origin routes to your Workshop server.`,
    };
  }

  if (status === 200) {
    const classification = classifyWorkshopOAuthMetadata(body, normalizedOrigin);
    if (classification === "ready") {
      return {
        status: "ready",
        checkedUrl,
        httpStatus: 200,
        detail: "Workshop MCP OAuth discovery responded and is ready for external agents.",
      };
    }
    if (classification === "origin-mismatch") {
      return {
        status: "wrong-target",
        checkedUrl,
        httpStatus: 200,
        detail:
          "Workshop responded, but advertised a different OAuth origin (such as http://localhost/mcp) instead of this public origin. Save this URL as your Public HTTPS origin in Settings (or ALSTEAD_MCP_OAUTH_ALLOWED_ORIGINS) and verify your reverse proxy forwards Host and X-Forwarded-Proto: https.",
      };
    }
    return {
      status: "wrong-target",
      checkedUrl,
      httpStatus: 200,
      detail:
        "The origin responded with HTTP 200, but not with Workshop MCP OAuth metadata. Verify that this origin routes directly to your Workshop server.",
    };
  }

  if (status === 404 || status === 405 || (status >= 400 && status < 500)) {
    return {
      status: "wrong-target",
      checkedUrl,
      httpStatus: status,
      detail: `The origin returned HTTP ${status} for Workshop MCP OAuth discovery. Verify that this origin routes directly to your Workshop server.`,
    };
  }

  return {
    status: "unreachable",
    checkedUrl,
    httpStatus: status,
    detail: `The origin returned HTTP ${status}. Check that your tunnel or reverse proxy can reach Workshop.`,
  };
}

const defaultDnsLookup = (hostname: string): Promise<ReadonlyArray<DnsLookupEntry>> =>
  NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });

/**
 * SSRF-hardened reachability probe for a candidate external-agent public origin.
 * Validates the origin strictly, rejects loopback/private/link-local/CGNAT/special-use
 * targets both before and after DNS resolution, pins the HTTPS connection directly
 * to the validated IP (preventing DNS rebinding TOCTOU), and probes
 * `/.well-known/oauth-protected-resource/mcp` with no redirects, no credentials,
 * a 5s timeout, and a 16 KB response cap.
 */
export function checkMcpReachability(
  rawOrigin: string,
  deps?: McpReachabilityDeps,
): Effect.Effect<AuthCheckMcpReachabilityResult, McpReachabilityInvalidOriginError> {
  const dnsLookup = deps?.dnsLookup ?? defaultDnsLookup;

  return Effect.gen(function* () {
    const normalizedOrigin = normalizeExternalAgentPublicOrigin(rawOrigin);
    if (normalizedOrigin === null) {
      return yield* new McpReachabilityInvalidOriginError({
        message:
          "Origin must be a valid https:// origin with no credentials, path, query, or fragment.",
      });
    }

    const parsed = new URL(normalizedOrigin);
    const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (isBlockedHostname(bareHost)) {
      return yield* new McpReachabilityInvalidOriginError({
        message: "Origin points to a loopback, private, or reserved address and cannot be probed.",
      });
    }

    const checkedUrl = `${normalizedOrigin}${PROBE_PATH}`;
    const literalIpFamily = NodeNet.isIP(bareHost);
    let pinned: { readonly address: string; readonly family: 4 | 6 };

    if (literalIpFamily !== 0) {
      pinned = { address: bareHost, family: literalIpFamily === 6 ? 6 : 4 };
    } else {
      const addresses = yield* Effect.tryPromise(() => dnsLookup(bareHost)).pipe(
        Effect.orElseSucceed((): ReadonlyArray<DnsLookupEntry> | null => null),
      );
      if (addresses === null || addresses.length === 0) {
        return {
          status: "unreachable",
          checkedUrl,
          httpStatus: null,
          detail:
            "Could not resolve the hostname via DNS. Check that the domain is configured and reachable from this machine.",
        } satisfies AuthCheckMcpReachabilityResult;
      }
      if (addresses.some((entry) => isBlockedIpAddress(entry.address))) {
        return yield* new McpReachabilityInvalidOriginError({
          message:
            "Origin resolves to a loopback, private, or reserved network address and cannot be probed.",
        });
      }
      const primary = addresses[0]!;
      const family: 4 | 6 = primary.family === 6 || NodeNet.isIPv6(primary.address) ? 6 : 4;
      pinned = { address: primary.address, family };
    }

    if (deps?.fetchImpl !== undefined) {
      const fetchImpl = deps.fetchImpl;
      const fetchResult = yield* Effect.tryPromise({
        try: () =>
          fetchImpl(checkedUrl, {
            method: "GET",
            redirect: "manual",
            credentials: "omit",
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: { accept: "application/json" },
          }),
        catch: safeNetworkErrorDetail,
      }).pipe(Effect.result);

      if (fetchResult._tag === "Failure") {
        return {
          status: "unreachable",
          checkedUrl,
          httpStatus: null,
          detail: fetchResult.failure,
        } satisfies AuthCheckMcpReachabilityResult;
      }

      const response = fetchResult.success;
      const status = response.status;
      let body = "";
      if (shouldReadProbeBody(status)) {
        const bodyResult = yield* Effect.tryPromise({
          try: () => readBoundedText(response, MAX_PROBE_BODY_BYTES),
          catch: safeNetworkErrorDetail,
        }).pipe(Effect.result);
        if (bodyResult._tag === "Failure") {
          return {
            status: "unreachable",
            checkedUrl,
            httpStatus: null,
            detail: bodyResult.failure,
          } satisfies AuthCheckMcpReachabilityResult;
        }
        body = bodyResult.success;
      } else {
        yield* Effect.promise(() => discardBody(response));
      }

      return classifyProbeResponse(
        { status, headers: response.headers, body },
        normalizedOrigin,
        checkedUrl,
      );
    }

    const probeImpl = deps?.pinnedProbeImpl ?? pinnedHttpsProbe;
    const port = parsed.port.length > 0 ? Number(parsed.port) : 443;
    const probeResult = yield* Effect.tryPromise({
      try: () =>
        probeImpl({
          address: pinned.address,
          family: pinned.family,
          hostname: bareHost,
          hostHeader: parsed.host,
          port,
          path: PROBE_PATH,
          timeoutMs: PROBE_TIMEOUT_MS,
          maxBodyBytes: MAX_PROBE_BODY_BYTES,
          isIpLiteral: literalIpFamily !== 0,
        }),
      catch: safeNetworkErrorDetail,
    }).pipe(Effect.result);

    if (probeResult._tag === "Failure") {
      return {
        status: "unreachable",
        checkedUrl,
        httpStatus: null,
        detail: probeResult.failure,
      } satisfies AuthCheckMcpReachabilityResult;
    }

    return classifyProbeResponse(probeResult.success, normalizedOrigin, checkedUrl);
  });
}
