// @effect-diagnostics globalDate:off
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import type { PatchlineHardeningCheck, PatchlineIndexDocument } from "@alstead/shared/securityScan";

const DEFAULT_PATCHLINE_DATA_BASE_URL =
  "https://raw.githubusercontent.com/ASV-Labs/patchline-data/main";
const CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4500;
const MAX_PATCHLINE_REDIRECTS = 5;
export const MAX_PATCHLINE_RESPONSE_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

export type PatchlineDnsLookup = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

const defaultDnsLookup: PatchlineDnsLookup = (hostname) =>
  NodeDns.promises.lookup(hostname, { all: true });

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isDisallowedNonLoopbackIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isDisallowedIpv6Address(rawIpv6: string, allowLoopback = false): boolean {
  const lower = rawIpv6.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "::" || lower === "0:0:0:0:0:0:0:0") return true;
  if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return !allowLoopback;

  // IPv4-mapped IPv6 e.g. ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice("::ffff:".length);
    const dotted = parseIpv4Octets(mapped);
    if (dotted !== null) {
      return isDisallowedNonLoopbackIpv4(dotted);
    }
    const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexPair) {
      const hi = Number.parseInt(hexPair[1]!, 16);
      const lo = Number.parseInt(hexPair[2]!, 16);
      return isDisallowedNonLoopbackIpv4([
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ]);
    }
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
  if (lower.startsWith("64:ff9b:") || lower.startsWith("0064:ff9b:")) {
    return true;
  }

  const firstHextetStr = lower.split(":")[0] ?? "";
  const firstHextet = Number.parseInt(firstHextetStr, 16);
  if (Number.isFinite(firstHextet)) {
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function isDisallowedPrivateOrMetadataHost(
  hostname: string,
  options?: { readonly allowLoopback?: boolean },
): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, "");
  const allowLoopback = options?.allowLoopback ?? false;
  if (LOOPBACK_HOSTS.has(lower)) {
    return !allowLoopback;
  }

  if (
    BLOCKED_METADATA_HOSTNAMES.has(lower) ||
    lower.endsWith(".metadata.google.internal") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 literal (with or without brackets)
  if ((lower.startsWith("[") && lower.endsWith("]")) || NodeNet.isIP(lower) === 6) {
    return isDisallowedIpv6Address(lower, allowLoopback);
  }

  // Standard IPv4 literal
  const ipv4 = parseIpv4Octets(lower);
  if (ipv4 !== null) {
    return isDisallowedNonLoopbackIpv4(ipv4);
  }

  // Reject single-integer or hex/octal IPv4 encodings (e.g. http://2852039166 or 0xa9fea9fe)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(lower)) {
    return true;
  }

  return false;
}

export function validatePatchlineBaseUrl(
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean },
): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Patchline data base URL: ${rawUrl}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Patchline data base URL must not contain embedded credentials.");
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(hostname);
  const allowLoopback = options?.allowLoopback ?? true;
  if (isLoopback && !allowLoopback) {
    throw new Error(
      `Patchline data URL host '${hostname}' redirects to loopback from a non-loopback origin and is blocked.`,
    );
  }
  const allowedProtocol =
    parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback && allowLoopback);
  if (!allowedProtocol) {
    throw new Error(
      `Patchline data base URL must use https: (or http: on loopback), got protocol '${parsed.protocol}'.`,
    );
  }
  if (isDisallowedPrivateOrMetadataHost(hostname, { allowLoopback: isLoopback && allowLoopback })) {
    throw new Error(
      `Patchline data URL host '${hostname}' targets a private, link-local, or metadata address and is blocked.`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export interface PatchlineFeedSnapshot {
  readonly source: "live" | "cached" | "offline";
  readonly index: PatchlineIndexDocument;
  readonly hardening: readonly PatchlineHardeningCheck[];
  readonly generatedAt: string | null;
  readonly error: string | null;
}

interface CacheEntry {
  readonly fetchedAt: number;
  readonly index: PatchlineIndexDocument;
  readonly hardening: readonly PatchlineHardeningCheck[];
}

export class PatchlineClient {
  private cache: CacheEntry | null = null;
  private readonly rawBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookupImpl: PatchlineDnsLookup;
  private readonly maxResponseBytes: number;

  constructor(options?: {
    readonly baseUrl?: string;
    readonly fetchImpl?: typeof fetch;
    readonly dnsLookupImpl?: PatchlineDnsLookup;
    readonly maxResponseBytes?: number;
  }) {
    this.rawBaseUrl =
      options?.baseUrl ??
      process.env.ALSTEAD_PATCHLINE_DATA_BASE_URL ??
      DEFAULT_PATCHLINE_DATA_BASE_URL;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.dnsLookupImpl = options?.dnsLookupImpl ?? defaultDnsLookup;
    this.maxResponseBytes =
      options?.maxResponseBytes !== undefined && options.maxResponseBytes > 0
        ? Math.floor(options.maxResponseBytes)
        : MAX_PATCHLINE_RESPONSE_BYTES;
  }

  private async validateResolvedDns(urlStr: string, allowLoopback: boolean): Promise<void> {
    const parsed = new URL(urlStr);
    const hostname = parsed.hostname.toLowerCase();
    if (isLoopbackHostname(hostname)) return;
    const bare = hostname.replace(/^\[|\]$/g, "");
    // Literal IP addresses are already validated by `validatePatchlineBaseUrl`.
    if (NodeNet.isIP(bare) !== 0) return;
    const records = await this.dnsLookupImpl(bare);
    if (records.length === 0) {
      throw new Error(`Patchline DNS lookup returned no addresses for '${bare}'.`);
    }
    for (const record of records) {
      if (isDisallowedPrivateOrMetadataHost(record.address, { allowLoopback })) {
        throw new Error(
          `Patchline host '${bare}' resolved to blocked address '${record.address}'.`,
        );
      }
    }
  }

  async fetchFeed(): Promise<PatchlineFeedSnapshot> {
    const now = Date.now();
    if (this.cache && now - this.cache.fetchedAt < CACHE_TTL_MS) {
      return {
        source: "cached",
        index: this.cache.index,
        hardening: this.cache.hardening,
        generatedAt: this.cache.index.generated_at ?? null,
        error: null,
      };
    }

    try {
      const baseUrl = validatePatchlineBaseUrl(this.rawBaseUrl);
      const [indexRes, hardeningRes] = await Promise.all([
        this.fetchJson<PatchlineIndexDocument>(`${baseUrl}/index.json`),
        this.fetchJson<PatchlineHardeningCheck[]>(`${baseUrl}/hardening.json`).catch(
          () => [] as PatchlineHardeningCheck[],
        ),
      ]);

      const normalizedIndex: PatchlineIndexDocument = {
        ...(typeof indexRes?.generated_at === "string"
          ? { generated_at: indexRes.generated_at }
          : {}),
        ...(typeof indexRes?.count === "number" ? { count: indexRes.count } : {}),
        advisories: Array.isArray(indexRes?.advisories) ? indexRes.advisories : [],
      };
      const normalizedHardening = Array.isArray(hardeningRes) ? hardeningRes : [];

      this.cache = {
        fetchedAt: now,
        index: normalizedIndex,
        hardening: normalizedHardening,
      };

      return {
        source: "live",
        index: normalizedIndex,
        hardening: normalizedHardening,
        generatedAt: normalizedIndex.generated_at ?? null,
        error: null,
      };
    } catch (error) {
      if (this.cache) {
        return {
          source: "cached",
          index: this.cache.index,
          hardening: this.cache.hardening,
          generatedAt: this.cache.index.generated_at ?? null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        source: "offline",
        index: { advisories: [] },
        hardening: [],
        generatedAt: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async readBoundedText(response: Response): Promise<string> {
    const contentLengthRaw = response.headers?.get?.("content-length");
    if (contentLengthRaw !== null && contentLengthRaw !== undefined) {
      const declared = Number(contentLengthRaw);
      if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(
          `Patchline feed response exceeded max size (${declared} > ${this.maxResponseBytes} bytes).`,
        );
      }
    }

    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > this.maxResponseBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(
              `Patchline feed response exceeded max size (${totalBytes} > ${this.maxResponseBytes} bytes).`,
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder("utf-8").decode(combined);
    }

    if (typeof response.arrayBuffer === "function") {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > this.maxResponseBytes) {
        throw new Error(
          `Patchline feed response exceeded max size (${buffer.byteLength} > ${this.maxResponseBytes} bytes).`,
        );
      }
      return new TextDecoder("utf-8").decode(buffer);
    }

    const text = await response.text();
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength > this.maxResponseBytes) {
      throw new Error(
        `Patchline feed response exceeded max size (${byteLength} > ${this.maxResponseBytes} bytes).`,
      );
    }
    return text;
  }

  private async fetchJson<T>(url: string): Promise<T> {
    validatePatchlineBaseUrl(url);
    const initialParsed = new URL(url);
    const initialIsLoopback = isLoopbackHostname(initialParsed.hostname);
    let currentUrl = url;
    let previousProtocol = initialParsed.protocol;

    for (let redirectCount = 0; redirectCount <= MAX_PATCHLINE_REDIRECTS; redirectCount++) {
      validatePatchlineBaseUrl(currentUrl, { allowLoopback: initialIsLoopback });
      await this.validateResolvedDns(currentUrl, initialIsLoopback);

      const response = await this.fetchImpl(currentUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (REDIRECT_STATUS_CODES.has(response.status)) {
        const location = response.headers?.get?.("location");
        await response.body?.cancel?.().catch(() => {});
        if (!location) {
          throw new Error(`Patchline feed redirect (${response.status}) missing Location header.`);
        }
        if (redirectCount >= MAX_PATCHLINE_REDIRECTS) {
          throw new Error(`Patchline feed exceeded max redirects (${MAX_PATCHLINE_REDIRECTS}).`);
        }
        let nextParsed: URL;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          throw new Error(`Patchline feed returned invalid redirect Location: ${location}`);
        }
        // Block protocol downgrade https: -> http: on redirect.
        if (previousProtocol === "https:" && nextParsed.protocol !== "https:") {
          throw new Error(
            `Patchline feed attempted protocol downgrade from https: to ${nextParsed.protocol}.`,
          );
        }
        // Block external-to-loopback redirects and private/metadata hosts BEFORE issuing fetch().
        const nextUrl = nextParsed.toString();
        validatePatchlineBaseUrl(nextUrl, { allowLoopback: initialIsLoopback });
        await this.validateResolvedDns(nextUrl, initialIsLoopback);
        previousProtocol = nextParsed.protocol;
        currentUrl = nextUrl;
        continue;
      }
      if (response.url) {
        validatePatchlineBaseUrl(response.url, { allowLoopback: initialIsLoopback });
      }
      if (!response.ok) {
        throw new Error(`Patchline feed HTTP ${response.status}`);
      }
      const text = await this.readBoundedText(response);
      return JSON.parse(text) as T;
    }
    throw new Error(`Patchline feed exceeded max redirects (${MAX_PATCHLINE_REDIRECTS}).`);
  }
}
