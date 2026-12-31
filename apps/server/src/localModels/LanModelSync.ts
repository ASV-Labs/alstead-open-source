// @effect-diagnostics nodeBuiltinImport:off - Uses node:crypto (HMAC/SHA-256/timingSafeEqual), node:dns (DNS pinning), node:http/https (pinned IP connect with Host header), node:fs/promises (lstat/realpath/O_NOFOLLOW), and node:net (IP classification).
// @effect-diagnostics preferSchemaOverJson:off - Parses Ollama's dynamic on-disk manifest JSON and HTTP manifest responses with Schema validation.
/**
 * LanModelSync — authenticated, DNS-pinned, SHA-256-verified peer-to-peer Ollama model sync
 * over private networks (LAN / Tailscale).
 *
 * Security invariants:
 * - Transfer tokens are short-lived (10 min TTL), tag-scoped HMAC-SHA256 tokens bound to
 *   `{ tag, sourceEnvironmentId, expiresAt }`, verified in constant time (`timingSafeEqual`).
 * - Source endpoints inspect `OLLAMA_MODELS` / `~/.ollama/models` strictly via `realpath`,
 *   rejecting NUL bytes, `..` traversal, and symlinks, and validating `^sha256-[0-9a-f]{64}$`.
 * - Receiving pulls enforce `isPrivateNetworkAddress`, explicit link-local/metadata blocking
 *   (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0`), DNS pinning (resolve once, verify every IP is
 *   allowed private non-metadata, connect directly to pinned IP with `Host` header), and
 *   `redirect: "error"` (rejecting all 3xx responses).
 * - Every downloaded blob is streamed into a confined staging directory, verified against its
 *   expected SHA-256 digest before import into local Ollama, with cancel & progress tracking.
 *
 * @module localModels/LanModelSync
 */
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ComputeClusterError,
  EnvironmentId,
  isPrivateNetworkAddress,
  LanModelSyncManifest,
  type LanModelSyncFile,
  type LanModelSyncPullInput,
  type LanModelSyncPullList,
  type LanModelSyncPullState,
  type LanModelSyncPullStatusInput,
  type LanSyncTokenResult,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isStrictLoopbackUrl } from "../inference/loopbackUrl.ts";
import { OLLAMA_TAG, ollamaBaseUrl } from "./ollamaClient.ts";

export const LAN_SYNC_TOKEN_TTL_MS = 10 * 60 * 1000;
export const LAN_SYNC_MANIFEST_PATH = "/api/local-models/lan-sync/manifest";
export const LAN_SYNC_BLOB_PATH_PREFIX = "/api/local-models/lan-sync/blob";
const LAN_SYNC_HMAC_SECRET_NAME = "lan-model-sync-hmac";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const BLOB_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const BLOB_DIGEST_PATTERN = /^sha256-([0-9a-f]{64})$/;
const COLON_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/;

const LanSyncTokenClaimsSchema = Schema.Struct({
  version: Schema.Literal(1),
  tag: Schema.String,
  sourceEnvironmentId: EnvironmentId,
  expiresAt: Schema.Number,
});
const LanSyncTokenClaimsJson = Schema.fromJsonString(LanSyncTokenClaimsSchema);
const decodeLanSyncTokenClaims = Schema.decodeUnknownOption(LanSyncTokenClaimsJson);
const encodeLanSyncTokenClaims = Schema.encodeSync(LanSyncTokenClaimsJson);

const decodeManifestJson = Schema.decodeUnknownOption(Schema.fromJsonString(LanModelSyncManifest));

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname) =>
  NodeDns.promises.lookup(hostname, { all: true });

export interface PinnedHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: ReadableStream<Uint8Array> | null;
}

export type PinnedFetchFn = (input: {
  readonly protocol: "http:" | "https:";
  readonly pinnedIp: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly pathWithQuery: string;
  readonly hostHeader: string;
  readonly tlsServerName: string;
  readonly method: "GET" | "POST" | "HEAD";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array | NodeJS.ReadableStream;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}) => Promise<PinnedHttpResponse>;

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function isValidLanSyncTag(tag: string): boolean {
  const trimmed = tag.trim();
  if (trimmed === "" || trimmed.length > 160) return false;
  if (
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    trimmed.includes("://") ||
    /\s/.test(trimmed)
  ) {
    return false;
  }
  return (
    OLLAMA_TAG.test(trimmed) ||
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}){1,2}(?::[a-zA-Z0-9][a-zA-Z0-9._-]{0,60})?$/.test(
      trimmed,
    )
  );
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

/**
 * Returns true ONLY for private/loopback/CGNAT/Tailscale IP addresses that are safe LAN/peer
 * targets, explicitly rejecting public IPs, `0.0.0.0`, multicast, link-local (`169.254.0.0/16`
 * cloud metadata), and IPv6 link-local (`fe80::/10`).
 */
export function isAllowedPrivatePeerIp(rawIp: string): boolean {
  const clean = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (NodeNet.isIPv4(clean)) {
    const octets = parseIpv4Octets(clean);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 169 && b === 254) return false; // Block link-local / cloud metadata 169.254.0.0/16
    if (a === 0 || a >= 224) return false; // Block unspecified & multicast/reserved
    if (a === 127) return true; // Loopback
    if (a === 10) return true; // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
    return false;
  }
  if (NodeNet.isIPv6(clean)) {
    if (clean === "::" || clean === "0:0:0:0:0:0:0:0") return false;
    if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
    if (clean.startsWith("::ffff:")) {
      const suffix = clean.slice("::ffff:".length);
      if (NodeNet.isIPv4(suffix)) return isAllowedPrivatePeerIp(suffix);
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
      if (!hexPair) return false;
      const hi = Number.parseInt(hexPair[1]!, 16);
      const lo = Number.parseInt(hexPair[2]!, 16);
      return isAllowedPrivatePeerIp(
        `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
      );
    }
    const firstToken = clean.split(":")[0] ?? "";
    const firstHextet = Number.parseInt(firstToken, 16);
    if (!Number.isFinite(firstHextet)) return false;
    if ((firstHextet & 0xffc0) === 0xfe80) return false; // Block IPv6 link-local fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return false; // Block multicast ff00::/8
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    return false;
  }
  return false;
}

export interface PinnedPeerEndpoint {
  readonly originalUrl: URL;
  readonly protocol: "http:" | "https:";
  readonly pinnedIp: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly hostHeader: string;
  readonly tlsServerName: string;
  readonly basePath: string;
}

/**
 * Validates `sourceBaseUrl` as a credential-free private-network peer URL, resolves DNS once,
 * verifies EVERY resolved address is private and non-link-local/metadata, and returns a pinned
 * IP endpoint to connect to directly with the original `Host` header.
 */
export async function resolveAndPinPrivatePeer(
  sourceBaseUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<
  | { readonly ok: true; readonly endpoint: PinnedPeerEndpoint }
  | { readonly ok: false; readonly message: string }
> {
  const trimmed = sourceBaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "Peer base URL is not a valid URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: `Unsupported protocol "${parsed.protocol}" for LAN sync.` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, message: "Peer base URL must not contain embedded credentials." };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, message: "Peer base URL must not contain a query string or hash." };
  }
  const hostnameLower = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const bareHost = hostnameLower.replace(/^\[|\]$/g, "");
  if (BLOCKED_METADATA_HOSTNAMES.has(bareHost) || bareHost.endsWith(".metadata.google.internal")) {
    return { ok: false, message: `Blocked metadata host "${parsed.hostname}".` };
  }
  if (!isPrivateNetworkAddress(trimmed)) {
    return {
      ok: false,
      message: `Refused non-private peer URL "${parsed.hostname}"; LAN model sync only permits private network or Tailscale peers.`,
    };
  }
  // Explicitly reject link-local IP literals (isPrivateNetworkAddress returns true for 169.254/16).
  const ipVersion = NodeNet.isIP(bareHost);
  if (ipVersion !== 0) {
    if (!isAllowedPrivatePeerIp(bareHost)) {
      return {
        ok: false,
        message: `Refused disallowed peer IP "${bareHost}" (link-local, metadata, or public address).`,
      };
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return {
      ok: true,
      endpoint: {
        originalUrl: parsed,
        protocol: parsed.protocol,
        pinnedIp: bareHost,
        family: ipVersion === 6 ? 6 : 4,
        port,
        hostHeader: parsed.host,
        tlsServerName: bareHost,
        basePath: parsed.pathname.replace(/\/+$/, ""),
      },
    };
  }

  let records: ReadonlyArray<{ readonly address: string; readonly family: number }>;
  try {
    records = await dnsLookup(bareHost);
  } catch {
    return { ok: false, message: `DNS resolution failed for peer host "${bareHost}".` };
  }
  if (records.length === 0) {
    return { ok: false, message: `DNS lookup returned no addresses for peer host "${bareHost}".` };
  }
  for (const record of records) {
    if (!isAllowedPrivatePeerIp(record.address)) {
      return {
        ok: false,
        message: `Peer host "${bareHost}" resolved to disallowed address "${record.address}".`,
      };
    }
  }
  const primary = records[0]!;
  const pinnedVersion = NodeNet.isIP(primary.address);
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  return {
    ok: true,
    endpoint: {
      originalUrl: parsed,
      protocol: parsed.protocol,
      pinnedIp: primary.address,
      family: pinnedVersion === 6 ? 6 : 4,
      port,
      hostHeader: parsed.host,
      tlsServerName: bareHost,
      basePath: parsed.pathname.replace(/\/+$/, ""),
    },
  };
}

/**
 * Default pinned HTTP(S) request transport that connects directly to `pinnedIp`, sends the
 * pinned `Host` header + TLS SNI `servername`, and rejects ALL HTTP 3xx redirects (`redirect: "error"`).
 */
export const defaultPinnedFetch: PinnedFetchFn = (input) =>
  new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error("Request aborted."));
      return;
    }
    const headers: Record<string, string> = {
      ...input.headers,
      host: input.hostHeader,
    };
    const transport = input.protocol === "https:" ? NodeHttps : NodeHttp;
    const reqOptions: NodeHttps.RequestOptions = {
      host: input.pinnedIp,
      family: input.family,
      port: input.port,
      path: input.pathWithQuery,
      method: input.method,
      headers,
      timeout: input.timeoutMs,
      ...(input.protocol === "https:" && NodeNet.isIP(input.tlsServerName) === 0
        ? { servername: input.tlsServerName }
        : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(new Error(`Refused HTTP ${status} redirect during LAN model sync.`));
        return;
      }
      const normalizedHeaders: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          res.on("data", (chunk: Buffer) => {
            controller.enqueue(new Uint8Array(chunk));
          });
          res.on("end", () => {
            controller.close();
          });
          res.on("error", (err) => {
            controller.error(err);
          });
        },
        cancel() {
          res.destroy();
        },
      });
      resolve({ status, headers: normalizedHeaders, body });
    });

    const onAbort = () => {
      req.destroy(new Error("Download cancelled."));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy(new Error("LAN sync HTTP request timed out."));
    });
    req.on("error", (err) => {
      input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("close", () => {
      input.signal?.removeEventListener("abort", onAbort);
    });

    if (input.body === undefined) {
      req.end();
    } else if (typeof input.body === "string" || input.body instanceof Uint8Array) {
      req.end(input.body);
    } else {
      input.body.pipe(req);
    }
  });

export function defaultOllamaModelsDir(
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  const configured = env.OLLAMA_MODELS?.trim();
  if (configured && configured.length > 0) {
    return NodePath.resolve(configured);
  }
  return NodePath.join(NodeOS.homedir(), ".ollama", "models");
}

function parseOllamaManifestSegments(tag: string): {
  readonly registry: string;
  readonly namespace: string;
  readonly model: string;
  readonly tagName: string;
} | null {
  const trimmed = tag.trim();
  if (!isValidLanSyncTag(trimmed)) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  const hasTag = colonIdx > 0 && !trimmed.slice(colonIdx + 1).includes("/");
  const namePart = hasTag ? trimmed.slice(0, colonIdx) : trimmed;
  const tagName = hasTag ? trimmed.slice(colonIdx + 1) : "latest";
  if (!namePart || !tagName) return null;

  const parts = namePart.split("/");
  if (parts.length === 1) {
    return {
      registry: "registry.ollama.ai",
      namespace: "library",
      model: parts[0]!,
      tagName,
    };
  }
  if (parts.length === 2) {
    return {
      registry: "registry.ollama.ai",
      namespace: parts[0]!,
      model: parts[1]!,
      tagName,
    };
  }
  if (parts.length === 3) {
    return {
      registry: parts[0]!,
      namespace: parts[1]!,
      model: parts[2]!,
      tagName,
    };
  }
  return null;
}

/**
 * Resolves a path strictly inside `rootRealPath`, rejecting NUL bytes, `..` traversal,
 * and symlinks at any component inside `rootRealPath`.
 */
async function resolveConfinedNoSymlink(
  rootRealPath: string,
  segments: ReadonlyArray<string>,
): Promise<string | null> {
  let current = rootRealPath;
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\0") ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      return null;
    }
    const candidate = NodePath.join(current, segment);
    const stat = await NodeFSP.lstat(candidate).catch(() => null);
    if (stat === null || stat.isSymbolicLink()) {
      return null;
    }
    const real = await NodeFSP.realpath(candidate).catch(() => null);
    if (real === null || !real.startsWith(`${current}${NodePath.sep}`)) {
      return null;
    }
    current = real;
  }
  return current;
}

function normalizeBlobId(
  rawDigest: string,
): { readonly blobId: string; readonly hex: string } | null {
  const trimmed = rawDigest.trim().toLowerCase();
  const dashMatch = BLOB_DIGEST_PATTERN.exec(trimmed);
  if (dashMatch) {
    const hex = dashMatch[1]!;
    return { blobId: `sha256-${hex}`, hex };
  }
  const colonMatch = COLON_DIGEST_PATTERN.exec(trimmed);
  if (colonMatch) {
    const hex = colonMatch[1]!;
    return { blobId: `sha256-${hex}`, hex };
  }
  return null;
}

function parseBearerHeader(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

export interface LanModelSyncOptions {
  readonly ollamaModelsDir?: string;
  readonly ollamaBaseUrl?: string;
  readonly secret?: Uint8Array;
  readonly dnsLookup?: DnsLookupFn;
  readonly pinnedFetch?: PinnedFetchFn;
  readonly loopbackFetch?: typeof fetch;
  readonly stagingParentDir?: string;
}

const ParsedOllamaManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    config: Schema.optional(
      Schema.Struct({
        digest: Schema.optional(Schema.String),
        size: Schema.optional(Schema.Number),
      }),
    ),
    layers: Schema.optional(
      Schema.Array(
        Schema.Struct({
          digest: Schema.optional(Schema.String),
          size: Schema.optional(Schema.Number),
        }),
      ),
    ),
  }),
);
const decodeOllamaManifest = Schema.decodeUnknownOption(ParsedOllamaManifestSchema);

export class LanModelSync extends Context.Service<
  LanModelSync,
  {
    readonly issueLanSyncToken: (
      tag: string,
    ) => Effect.Effect<LanSyncTokenResult, ComputeClusterError>;
    readonly verifyLanSyncToken: (
      token: string,
      expectedTag?: string,
    ) => Effect.Effect<{ readonly tag: string; readonly expiresAt: number } | null>;
    readonly inspectLocalManifest: (
      tag: string,
    ) => Effect.Effect<LanModelSyncManifest, ComputeClusterError>;
    readonly handleManifestRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly handleBlobRequest: (
      request: HttpServerRequest.HttpServerRequest,
      digestParam: string,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly pullFromPeer: (
      input: LanModelSyncPullInput,
    ) => Effect.Effect<LanModelSyncPullState, ComputeClusterError>;
    readonly getPeerPullStatus: (
      input?: LanModelSyncPullStatusInput,
    ) => Effect.Effect<LanModelSyncPullList>;
    readonly cancelPull: (tag: string) => Effect.Effect<boolean>;
  }
>()("@alstead/server/localModels/LanModelSync") {}

export const makeWith = (options: LanModelSyncOptions = {}) =>
  Effect.gen(function* () {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const secretStoreOption = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const serverConfigOption = yield* Effect.serviceOption(ServerConfig.ServerConfig);

    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const descriptor = yield* serverEnvironment.getDescriptor;
    const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
    const pinnedFetch = options.pinnedFetch ?? defaultPinnedFetch;
    const loopbackFetch = options.loopbackFetch ?? globalThis.fetch;
    const localOllamaBase = options.ollamaBaseUrl ?? ollamaBaseUrl();

    const resolveModelsDir = (): string => {
      if (options.ollamaModelsDir !== undefined) {
        return NodePath.resolve(options.ollamaModelsDir);
      }
      return defaultOllamaModelsDir();
    };

    const resolveStagingParent = (): string => {
      if (options.stagingParentDir !== undefined) {
        return NodePath.resolve(options.stagingParentDir);
      }
      if (Option.isSome(serverConfigOption)) {
        return NodePath.join(serverConfigOption.value.stateDir, "lan-sync-staging");
      }
      return NodePath.join(NodeOS.tmpdir(), "alstead-lan-sync");
    };

    const hmacSecret: Uint8Array =
      options.secret ??
      (Option.isSome(secretStoreOption)
        ? yield* secretStoreOption.value
            .getOrCreateRandom(LAN_SYNC_HMAC_SECRET_NAME, 32)
            .pipe(Effect.orElseSucceed(() => NodeCrypto.randomBytes(32)))
        : NodeCrypto.randomBytes(32));

    const pulls = new Map<string, LanModelSyncPullState>();
    const pullControllers = new Map<string, AbortController>();
    const pullRunTokens = new Map<string, number>();
    let nextPullToken = 0;

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        pullRunTokens.clear();
        for (const controller of pullControllers.values()) {
          controller.abort();
        }
        pullControllers.clear();
      }),
    );

    const issueLanSyncToken = Effect.fn("LanModelSync.issueLanSyncToken")(function* (
      rawTag: string,
    ) {
      const tag = rawTag.trim();
      if (!isValidLanSyncTag(tag)) {
        return yield* new ComputeClusterError({
          code: "invalid_tag",
          message: `Invalid model tag "${rawTag}" for LAN sync.`,
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const expiresAtMs = nowMs + LAN_SYNC_TOKEN_TTL_MS;
      const payload = encodeLanSyncTokenClaims({
        version: 1,
        tag,
        sourceEnvironmentId: environmentId,
        expiresAt: expiresAtMs,
      });
      const encodedPayload = base64UrlEncode(payload);
      const signature = signPayload(encodedPayload, hmacSecret);
      const token = `${encodedPayload}.${signature}`;
      const expiresAtIso = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
      return {
        token,
        tag,
        expiresAt: expiresAtIso,
        manifestPath: `${LAN_SYNC_MANIFEST_PATH}?tag=${encodeURIComponent(tag)}`,
      } satisfies LanSyncTokenResult;
    });

    const verifyLanSyncToken = Effect.fn("LanModelSync.verifyLanSyncToken")(function* (
      token: string,
      expectedTag?: string,
    ) {
      const trimmed = token.trim();
      const dotIndex = trimmed.indexOf(".");
      if (dotIndex <= 0 || dotIndex === trimmed.length - 1 || trimmed.includes(".", dotIndex + 1)) {
        return null;
      }
      const encodedPayload = trimmed.slice(0, dotIndex);
      const providedSignature = trimmed.slice(dotIndex + 1);
      const expectedSignature = signPayload(encodedPayload, hmacSecret);
      if (!timingSafeEqualBase64Url(providedSignature, expectedSignature)) {
        return null;
      }
      const decodedOpt = yield* Effect.try(() => base64UrlDecodeUtf8(encodedPayload)).pipe(
        Effect.option,
      );
      if (Option.isNone(decodedOpt)) {
        return null;
      }
      const parsed = Option.getOrNull(decodeLanSyncTokenClaims(decodedOpt.value));
      if (parsed === null) {
        return null;
      }
      if (parsed.sourceEnvironmentId !== environmentId) {
        return null;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= nowMs) {
        return null;
      }
      if (expectedTag !== undefined && parsed.tag !== expectedTag.trim()) {
        return null;
      }
      return { tag: parsed.tag, expiresAt: parsed.expiresAt };
    });

    const inspectLocalManifest = Effect.fn("LanModelSync.inspectLocalManifest")(function* (
      rawTag: string,
    ) {
      const tag = rawTag.trim();
      const segments = parseOllamaManifestSegments(tag);
      if (segments === null) {
        return yield* new ComputeClusterError({
          code: "invalid_tag",
          message: `Invalid model tag "${rawTag}".`,
        });
      }
      const modelsRoot = resolveModelsDir();
      const modelsRootReal = yield* Effect.tryPromise({
        try: async () => NodeFSP.realpath(modelsRoot),
        catch: () =>
          new ComputeClusterError({
            code: "models_dir_unavailable",
            message: "Local Ollama models directory does not exist.",
          }),
      });

      const manifestPath = yield* Effect.tryPromise({
        try: async () =>
          resolveConfinedNoSymlink(modelsRootReal, [
            "manifests",
            segments.registry,
            segments.namespace,
            segments.model,
            segments.tagName,
          ]),
        catch: () =>
          new ComputeClusterError({
            code: "manifest_error",
            message: `Failed to inspect manifest for "${tag}".`,
          }),
      });
      if (manifestPath === null) {
        return yield* new ComputeClusterError({
          code: "manifest_not_found",
          message: `Model manifest for "${tag}" not found or rejected by path safety check.`,
        });
      }

      const manifestText = yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(
            manifestPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
          );
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
              throw new Error("Manifest file is invalid or exceeds size limit.");
            }
            return await handle.readFile("utf8");
          } finally {
            await handle.close();
          }
        },
        catch: (err) =>
          new ComputeClusterError({
            code: "manifest_read_failed",
            message: err instanceof Error ? err.message : "Failed to read manifest.",
          }),
      });

      const parsedManifest = Option.getOrNull(decodeOllamaManifest(manifestText));
      if (parsedManifest === null) {
        return yield* new ComputeClusterError({
          code: "manifest_invalid",
          message: `Ollama manifest for "${tag}" is malformed.`,
        });
      }

      const rawDigests: Array<string> = [];
      if (parsedManifest.config?.digest) {
        rawDigests.push(parsedManifest.config.digest);
      }
      for (const layer of parsedManifest.layers ?? []) {
        if (layer.digest) {
          rawDigests.push(layer.digest);
        }
      }

      const seenBlobIds = new Set<string>();
      const files: Array<LanModelSyncFile> = [];
      let totalBytes = 0;

      for (const rawDigest of rawDigests) {
        const normalized = normalizeBlobId(rawDigest);
        if (normalized === null) {
          return yield* new ComputeClusterError({
            code: "invalid_digest",
            message: `Manifest contains unsupported digest "${rawDigest}".`,
          });
        }
        if (seenBlobIds.has(normalized.blobId)) continue;
        seenBlobIds.add(normalized.blobId);

        const blobPath = yield* Effect.tryPromise({
          try: async () => resolveConfinedNoSymlink(modelsRootReal, ["blobs", normalized.blobId]),
          catch: () =>
            new ComputeClusterError({
              code: "blob_error",
              message: `Failed to locate blob "${normalized.blobId}".`,
            }),
        });
        if (blobPath === null) {
          return yield* new ComputeClusterError({
            code: "blob_not_found",
            message: `Blob "${normalized.blobId}" not found or rejected by path safety check.`,
          });
        }

        const stat = yield* Effect.tryPromise({
          try: async () => NodeFSP.lstat(blobPath),
          catch: () =>
            new ComputeClusterError({
              code: "blob_stat_failed",
              message: `Failed to stat blob "${normalized.blobId}".`,
            }),
        });
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return yield* new ComputeClusterError({
            code: "blob_unsafe",
            message: `Blob "${normalized.blobId}" must be a regular non-symlink file.`,
          });
        }

        const sizeBytes = Math.max(0, Math.floor(stat.size));
        totalBytes += sizeBytes;
        files.push({
          relativePath: `blobs/${normalized.blobId}`,
          sha256: normalized.hex,
          sizeBytes,
        });
      }

      const manifestDigest = NodeCrypto.createHash("sha256").update(manifestText).digest("hex");

      return {
        tag,
        digest: `sha256-${manifestDigest}`,
        totalBytes,
        files,
        sourceEnvironmentId: environmentId,
        sourceLabel: descriptor.label,
      } satisfies LanModelSyncManifest;
    });

    const handleManifestRequest = Effect.fn("LanModelSync.handleManifestRequest")(function* (
      request: HttpServerRequest.HttpServerRequest,
    ) {
      const token = parseBearerHeader(request.headers.authorization);
      if (token === null) {
        return HttpServerResponse.jsonUnsafe({ error: "unauthorized" }, { status: 401 });
      }
      const reqUrl = HttpServerRequest.toURL(request);
      const rawTag = Option.isSome(reqUrl) ? reqUrl.value.searchParams.get("tag") : null;
      if (!rawTag || !isValidLanSyncTag(rawTag)) {
        return HttpServerResponse.jsonUnsafe({ error: "invalid_tag" }, { status: 400 });
      }
      const tag = rawTag.trim();
      const verified = yield* verifyLanSyncToken(token, tag);
      if (verified === null) {
        return HttpServerResponse.jsonUnsafe({ error: "forbidden" }, { status: 403 });
      }
      const manifestResult = yield* inspectLocalManifest(tag).pipe(Effect.result);
      if (Result.isFailure(manifestResult)) {
        const status =
          manifestResult.failure.code === "manifest_not_found" ||
          manifestResult.failure.code === "blob_not_found"
            ? 404
            : 400;
        return HttpServerResponse.jsonUnsafe(
          { error: manifestResult.failure.code, message: manifestResult.failure.message },
          { status },
        );
      }
      return HttpServerResponse.jsonUnsafe(manifestResult.success, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    });

    const handleBlobRequest = Effect.fn("LanModelSync.handleBlobRequest")(function* (
      request: HttpServerRequest.HttpServerRequest,
      digestParam: string,
    ) {
      const token = parseBearerHeader(request.headers.authorization);
      if (token === null) {
        return HttpServerResponse.jsonUnsafe({ error: "unauthorized" }, { status: 401 });
      }
      const normalized = BLOB_DIGEST_PATTERN.exec(digestParam.trim().toLowerCase());
      if (normalized === null) {
        return HttpServerResponse.jsonUnsafe({ error: "invalid_digest" }, { status: 400 });
      }
      const blobId = `sha256-${normalized[1]!}`;
      const verified = yield* verifyLanSyncToken(token);
      if (verified === null) {
        return HttpServerResponse.jsonUnsafe({ error: "forbidden" }, { status: 403 });
      }

      // Enforce tag scoping: the requested blob MUST belong to the token's authorized tag.
      const manifestResult = yield* inspectLocalManifest(verified.tag).pipe(Effect.result);
      if (Result.isFailure(manifestResult)) {
        return HttpServerResponse.jsonUnsafe({ error: "manifest_not_found" }, { status: 404 });
      }
      const belongsToTag = manifestResult.success.files.some(
        (file) => file.relativePath === `blobs/${blobId}`,
      );
      if (!belongsToTag) {
        return HttpServerResponse.jsonUnsafe({ error: "blob_not_in_tag" }, { status: 403 });
      }

      const modelsRoot = resolveModelsDir();
      const modelsRootReal = yield* Effect.tryPromise({
        try: async () => NodeFSP.realpath(modelsRoot),
        catch: () =>
          new ComputeClusterError({
            code: "models_dir_unavailable",
            message: "Local Ollama models directory does not exist.",
          }),
      }).pipe(Effect.option);
      if (Option.isNone(modelsRootReal)) {
        return HttpServerResponse.jsonUnsafe({ error: "models_dir_unavailable" }, { status: 404 });
      }

      const blobPath = yield* Effect.promise(() =>
        resolveConfinedNoSymlink(modelsRootReal.value, ["blobs", blobId]).catch(() => null),
      );
      if (blobPath === null) {
        return HttpServerResponse.jsonUnsafe({ error: "blob_not_found" }, { status: 404 });
      }

      const fileStat = yield* Effect.promise(async () => {
        try {
          const st = await NodeFSP.lstat(blobPath);
          if (st.isSymbolicLink() || !st.isFile()) return null;
          return st;
        } catch {
          return null;
        }
      });
      if (fileStat === null) {
        return HttpServerResponse.jsonUnsafe({ error: "blob_not_found" }, { status: 404 });
      }

      const stream = Stream.fromAsyncIterable(
        NodeFS.createReadStream(blobPath, { highWaterMark: 256 * 1024 }),
        (cause) => cause,
      ).pipe(Stream.map((chunk) => new Uint8Array(chunk)));

      return HttpServerResponse.stream(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(fileStat.size),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    });

    const updatePullState = (tag: string, patch: Partial<LanModelSyncPullState>) => {
      const prev = pulls.get(tag);
      if (!prev) return;
      pulls.set(tag, {
        ...prev,
        ...patch,
      });
    };

    const runPullTransfer = async (input: {
      readonly endpoint: PinnedPeerEndpoint;
      readonly tag: string;
      readonly transferToken: string;
      readonly runToken: number;
      readonly signal: AbortSignal;
    }): Promise<void> => {
      const isStale = () => pullRunTokens.get(input.tag) !== input.runToken;
      let stagingDir: string | null = null;
      try {
        const manifestPath = `${input.endpoint.basePath}${LAN_SYNC_MANIFEST_PATH}?tag=${encodeURIComponent(input.tag)}`;
        const manifestRes = await pinnedFetch({
          protocol: input.endpoint.protocol,
          pinnedIp: input.endpoint.pinnedIp,
          family: input.endpoint.family,
          port: input.endpoint.port,
          pathWithQuery: manifestPath,
          hostHeader: input.endpoint.hostHeader,
          tlsServerName: input.endpoint.tlsServerName,
          method: "GET",
          headers: {
            authorization: `Bearer ${input.transferToken}`,
            accept: "application/json",
          },
          timeoutMs: REQUEST_TIMEOUT_MS,
          signal: input.signal,
        });

        if (manifestRes.status < 200 || manifestRes.status >= 300 || manifestRes.body === null) {
          if (!isStale()) {
            updatePullState(input.tag, {
              status: "failed",
              error: `Peer returned HTTP ${manifestRes.status} for manifest.`,
            });
          }
          return;
        }

        const reader = manifestRes.body.getReader();
        const manifestChunks: Uint8Array[] = [];
        let manifestBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          manifestBytes += value.byteLength;
          if (manifestBytes > MAX_MANIFEST_BYTES) {
            await reader.cancel().catch(() => undefined);
            if (!isStale()) {
              updatePullState(input.tag, {
                status: "failed",
                error: "Peer manifest exceeded 1 MiB safety limit.",
              });
            }
            return;
          }
          manifestChunks.push(value);
        }
        const manifestText = Buffer.concat(manifestChunks, manifestBytes).toString("utf8");
        const manifestOpt = decodeManifestJson(manifestText);
        if (Option.isNone(manifestOpt)) {
          if (!isStale()) {
            updatePullState(input.tag, {
              status: "failed",
              error: "Peer returned a malformed LAN sync manifest.",
            });
          }
          return;
        }
        const manifest = manifestOpt.value;
        if (manifest.tag !== input.tag) {
          if (!isStale()) {
            updatePullState(input.tag, {
              status: "failed",
              error: `Peer manifest tag "${manifest.tag}" did not match requested tag "${input.tag}".`,
            });
          }
          return;
        }

        if (!isStale()) {
          updatePullState(input.tag, {
            status: "transferring",
            totalBytes: manifest.totalBytes,
            bytesTransferred: 0,
          });
        }

        const stagingParent = resolveStagingParent();
        await NodeFSP.mkdir(stagingParent, { recursive: true, mode: 0o700 });
        const stagingParentReal = await NodeFSP.realpath(stagingParent);
        stagingDir = await NodeFSP.mkdtemp(NodePath.join(stagingParentReal, "pull-"));
        const stagingDirReal = await NodeFSP.realpath(stagingDir);

        const stagedBlobs: Array<{
          readonly blobId: string;
          readonly hex: string;
          readonly path: string;
          readonly sizeBytes: number;
        }> = [];
        let bytesTransferred = 0;

        for (const file of manifest.files) {
          if (input.signal.aborted || isStale()) return;
          const fileName = NodePath.posix.basename(file.relativePath);
          const parsedBlob = BLOB_DIGEST_PATTERN.exec(fileName.toLowerCase());
          const expectedHex = file.sha256.toLowerCase();
          if (
            parsedBlob === null ||
            !/^[0-9a-f]{64}$/.test(expectedHex) ||
            parsedBlob[1] !== expectedHex
          ) {
            if (!isStale()) {
              updatePullState(input.tag, {
                status: "failed",
                error: `Invalid blob descriptor "${file.relativePath}" in peer manifest.`,
              });
            }
            return;
          }
          const blobId = `sha256-${expectedHex}`;
          const stagedPath = NodePath.join(stagingDirReal, blobId);
          if (NodePath.dirname(stagedPath) !== stagingDirReal) {
            if (!isStale()) {
              updatePullState(input.tag, {
                status: "failed",
                error: "Confined staging path check failed.",
              });
            }
            return;
          }

          const blobPath = `${input.endpoint.basePath}${LAN_SYNC_BLOB_PATH_PREFIX}/${encodeURIComponent(blobId)}`;
          const blobRes = await pinnedFetch({
            protocol: input.endpoint.protocol,
            pinnedIp: input.endpoint.pinnedIp,
            family: input.endpoint.family,
            port: input.endpoint.port,
            pathWithQuery: blobPath,
            hostHeader: input.endpoint.hostHeader,
            tlsServerName: input.endpoint.tlsServerName,
            method: "GET",
            headers: {
              authorization: `Bearer ${input.transferToken}`,
            },
            timeoutMs: BLOB_DOWNLOAD_TIMEOUT_MS,
            signal: input.signal,
          });

          if (blobRes.status < 200 || blobRes.status >= 300 || blobRes.body === null) {
            if (!isStale()) {
              updatePullState(input.tag, {
                status: "failed",
                error: `Peer returned HTTP ${blobRes.status} for blob ${blobId}.`,
              });
            }
            return;
          }

          const hasher = NodeCrypto.createHash("sha256");
          const writeHandle = await NodeFSP.open(stagedPath, "w", 0o600);
          let fileBytes = 0;
          try {
            const blobReader = blobRes.body.getReader();
            while (true) {
              const { done, value } = await blobReader.read();
              if (done) break;
              if (!value) continue;
              hasher.update(value);
              await writeHandle.write(value);
              fileBytes += value.byteLength;
              bytesTransferred += value.byteLength;
              if (!isStale()) {
                updatePullState(input.tag, { bytesTransferred });
              }
            }
          } finally {
            await writeHandle.close();
          }

          if (!isStale()) {
            updatePullState(input.tag, { status: "verifying" });
          }

          const actualHex = hasher.digest("hex");
          if (actualHex !== expectedHex) {
            await NodeFSP.unlink(stagedPath).catch(() => undefined);
            if (!isStale()) {
              updatePullState(input.tag, {
                status: "failed",
                error: `SHA-256 verification failed for ${blobId}: expected ${expectedHex}, got ${actualHex}.`,
              });
            }
            return;
          }

          stagedBlobs.push({ blobId, hex: expectedHex, path: stagedPath, sizeBytes: fileBytes });
          if (!isStale()) {
            updatePullState(input.tag, { status: "transferring" });
          }
        }

        if (input.signal.aborted || isStale()) return;

        if (!isStale()) {
          updatePullState(input.tag, { status: "verifying" });
        }

        // Import verified blobs into local Ollama (loopback API first, validated OLLAMA_MODELS fallback).
        const imported = await importBlobsIntoLocalOllama({
          localOllamaBase,
          tag: input.tag,
          blobs: stagedBlobs,
          modelsDir: resolveModelsDir(),
          loopbackFetch,
          signal: input.signal,
        });

        if (!imported.ok) {
          if (!isStale()) {
            updatePullState(input.tag, {
              status: "failed",
              error: imported.error,
            });
          }
          return;
        }

        if (!isStale()) {
          updatePullState(input.tag, {
            status: "completed",
            bytesTransferred,
            totalBytes: Math.max(manifest.totalBytes, bytesTransferred),
          });
        }
      } catch (err) {
        if (!isStale()) {
          updatePullState(input.tag, {
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (stagingDir !== null) {
          await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (pullRunTokens.get(input.tag) === input.runToken) {
          pullRunTokens.delete(input.tag);
          pullControllers.delete(input.tag);
        }
      }
    };

    const pullFromPeer = Effect.fn("LanModelSync.pullFromPeer")(function* (
      input: LanModelSyncPullInput,
    ) {
      const tag = input.tag.trim();
      if (!isValidLanSyncTag(tag)) {
        return yield* new ComputeClusterError({
          code: "invalid_tag",
          message: `Invalid model tag "${input.tag}".`,
        });
      }
      const token = input.transferToken.trim();
      if (token === "") {
        return yield* new ComputeClusterError({
          code: "invalid_token",
          message: "Transfer token must not be empty.",
        });
      }

      const activePull = [...pulls.values()].find(
        (p) =>
          p.tag !== tag &&
          (p.status === "queued" || p.status === "transferring" || p.status === "verifying"),
      );
      if (activePull !== undefined) {
        return yield* new ComputeClusterError({
          code: "pull_in_progress",
          message: `Wait for LAN sync of "${activePull.tag}" to finish first.`,
        });
      }

      const pinned = yield* Effect.tryPromise({
        try: () => resolveAndPinPrivatePeer(input.sourceBaseUrl, dnsLookup),
        catch: (err) =>
          new ComputeClusterError({
            code: "peer_resolution_failed",
            message: err instanceof Error ? err.message : "Failed to resolve peer URL.",
          }),
      });
      if (!pinned.ok) {
        return yield* new ComputeClusterError({
          code: "peer_rejected",
          message: pinned.message,
        });
      }

      const existing = pulls.get(tag);
      if (
        existing &&
        (existing.status === "queued" ||
          existing.status === "transferring" ||
          existing.status === "verifying")
      ) {
        return existing;
      }

      const previousController = pullControllers.get(tag);
      previousController?.abort();
      const controller = new AbortController();
      const runToken = ++nextPullToken;
      pullControllers.set(tag, controller);
      pullRunTokens.set(tag, runToken);

      const initialState: LanModelSyncPullState = {
        sourceBaseUrl: input.sourceBaseUrl.trim(),
        tag,
        transferToken: token,
        status: "queued",
        bytesTransferred: 0,
        totalBytes: 0,
      };
      pulls.set(tag, initialState);

      void runPullTransfer({
        endpoint: pinned.endpoint,
        tag,
        transferToken: token,
        runToken,
        signal: controller.signal,
      });

      return initialState;
    });

    const getPeerPullStatus = (
      input?: LanModelSyncPullStatusInput,
    ): Effect.Effect<LanModelSyncPullList> =>
      Effect.sync(() => {
        const targetTag = input?.tag?.trim();
        const list =
          targetTag && targetTag.length > 0
            ? (() => {
                const found = pulls.get(targetTag);
                return found ? [found] : [];
              })()
            : [...pulls.values()];
        return { pulls: list } satisfies LanModelSyncPullList;
      }).pipe(Effect.withSpan("LanModelSync.getPeerPullStatus"));

    const cancelPull = (rawTag: string): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const tag = rawTag.trim();
        const controller = pullControllers.get(tag);
        if (controller === undefined) {
          return false;
        }
        pullRunTokens.delete(tag);
        pullControllers.delete(tag);
        controller.abort();
        updatePullState(tag, {
          status: "failed",
          error: "LAN model sync cancelled.",
        });
        return true;
      }).pipe(Effect.withSpan("LanModelSync.cancelPull"));

    return LanModelSync.of({
      issueLanSyncToken,
      verifyLanSyncToken,
      inspectLocalManifest,
      handleManifestRequest,
      handleBlobRequest,
      pullFromPeer,
      getPeerPullStatus,
      cancelPull,
    });
  });

async function importBlobsIntoLocalOllama(input: {
  readonly localOllamaBase: string;
  readonly tag: string;
  readonly blobs: ReadonlyArray<{
    readonly blobId: string;
    readonly hex: string;
    readonly path: string;
    readonly sizeBytes: number;
  }>;
  readonly modelsDir: string;
  readonly loopbackFetch: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  if (isStrictLoopbackUrl(input.localOllamaBase)) {
    try {
      let apiReachable = true;
      for (const blob of input.blobs) {
        const digest = `sha256:${blob.hex}`;
        const headRes = await input.loopbackFetch(
          `${input.localOllamaBase}/api/blobs/${encodeURIComponent(digest)}`,
          {
            method: "HEAD",
            redirect: "error",
            signal: input.signal,
          },
        );
        if (headRes.status === 404) {
          const bytes = await NodeFSP.readFile(blob.path);
          const postRes = await input.loopbackFetch(
            `${input.localOllamaBase}/api/blobs/${encodeURIComponent(digest)}`,
            {
              method: "POST",
              headers: { "content-type": "application/octet-stream" },
              body: bytes,
              redirect: "error",
              signal: input.signal,
            },
          );
          if (!postRes.ok) {
            apiReachable = false;
            break;
          }
        } else if (!headRes.ok) {
          apiReachable = false;
          break;
        }
      }

      if (apiReachable && input.blobs.length > 0) {
        const filesMap: Record<string, string> = {};
        for (const blob of input.blobs) {
          filesMap[blob.blobId] = `sha256:${blob.hex}`;
        }
        const createRes = await input.loopbackFetch(`${input.localOllamaBase}/api/create`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: input.tag,
            files: filesMap,
            stream: false,
          }),
          redirect: "error",
          signal: input.signal,
        });
        if (createRes.ok) {
          return { ok: true };
        }
      }
    } catch {
      // Fall through to validated OLLAMA_MODELS directory import when Ollama HTTP API is unavailable.
    }
  }

  // Fallback: copy verified blobs into confined OLLAMA_MODELS/blobs directory + write manifest.
  try {
    const segments = parseOllamaManifestSegments(input.tag);
    if (segments === null) {
      return { ok: false, error: `Invalid model tag "${input.tag}".` };
    }
    await NodeFSP.mkdir(input.modelsDir, { recursive: true, mode: 0o755 });
    const rootReal = await NodeFSP.realpath(input.modelsDir);
    const blobsDir = NodePath.join(rootReal, "blobs");
    await NodeFSP.mkdir(blobsDir, { recursive: true, mode: 0o755 });
    const blobsDirReal = await NodeFSP.realpath(blobsDir);
    if (!blobsDirReal.startsWith(`${rootReal}${NodePath.sep}`)) {
      return { ok: false, error: "Unsafe OLLAMA_MODELS blobs directory." };
    }

    for (const blob of input.blobs) {
      const targetBlob = NodePath.join(blobsDirReal, blob.blobId);
      if (NodePath.dirname(targetBlob) !== blobsDirReal) {
        return { ok: false, error: `Unsafe blob destination for ${blob.blobId}.` };
      }
      const existing = await NodeFSP.lstat(targetBlob).catch(() => null);
      if (existing !== null && existing.isSymbolicLink()) {
        return { ok: false, error: `Refused symlink at blob target ${blob.blobId}.` };
      }
      if (existing === null) {
        const tmpTarget = `${targetBlob}.part-${NodeCrypto.randomUUID()}`;
        await NodeFSP.copyFile(blob.path, tmpTarget);
        await NodeFSP.rename(tmpTarget, targetBlob);
      }
    }

    const manifestDir = NodePath.join(
      rootReal,
      "manifests",
      segments.registry,
      segments.namespace,
      segments.model,
    );
    await NodeFSP.mkdir(manifestDir, { recursive: true, mode: 0o755 });
    const manifestDirReal = await NodeFSP.realpath(manifestDir);
    if (!manifestDirReal.startsWith(`${rootReal}${NodePath.sep}`)) {
      return { ok: false, error: "Unsafe OLLAMA_MODELS manifest directory." };
    }
    const manifestFile = NodePath.join(manifestDirReal, segments.tagName);
    const manifestStat = await NodeFSP.lstat(manifestFile).catch(() => null);
    if (manifestStat !== null && manifestStat.isSymbolicLink()) {
      return { ok: false, error: "Refused symlink at manifest destination." };
    }

    const configBlob = input.blobs[0];
    const layerBlobs = input.blobs.slice(1);
    const ollamaManifest = {
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      ...(configBlob
        ? {
            config: {
              mediaType: "application/vnd.docker.container.image.v1+json",
              digest: `sha256:${configBlob.hex}`,
              size: configBlob.sizeBytes,
            },
          }
        : {}),
      layers: layerBlobs.map((b) => ({
        mediaType: "application/vnd.ollama.image.model",
        digest: `sha256:${b.hex}`,
        size: b.sizeBytes,
      })),
    };
    await NodeFSP.writeFile(manifestFile, JSON.stringify(ollamaManifest), { mode: 0o644 });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to import blobs into local Ollama.",
    };
  }
}

export const layer = Layer.effect(LanModelSync, makeWith());
