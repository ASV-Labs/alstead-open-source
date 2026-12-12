// Vendored from ASV-Labs/asv-agent-operations packages/workshop-contract/src/index.ts, sha256 2ce73de8…; do not edit here, edit upstream and re-vendor.
/**
 * @alstead/workshop-contract — the one place the wire contract between Alstead (hosted) and
 * Alstead Workshop (desktop) is written down.
 *
 * Both repos used to carry their own copies of these names and shapes; the 1 Nov 2026 inventory
 * found 14 duplicated shapes, 5 of them drifted. From v1 on, Alstead imports this package and
 * Workshop vendors this file unchanged (it has no dependencies on purpose: no Effect, no zod, no
 * Next, no Node APIs), and a drift test on each side asserts its own code still matches it.
 *
 * Changing a value here is a contract change: bump WORKSHOP_CONTRACT_VERSION when a change is
 * not backwards compatible, and ship both sides.
 */

/**
 * Contract version, served by Workshop in its environment descriptor as `contractVersion`.
 * Alstead treats a missing value as 0 (a Workshop older than this package).
 */
export const WORKSHOP_CONTRACT_VERSION = 1 as const;

/** The oldest contract Alstead still speaks to without asking the user to update Workshop. */
export const WORKSHOP_CONTRACT_MIN_SUPPORTED = 0 as const;

export type ContractCompatibility = "compatible" | "workshop-too-old" | "alstead-too-old";

/** How Alstead should treat a Workshop that reports `contractVersion` (or nothing). */
export function contractCompatibility(reported: unknown): ContractCompatibility {
  const version =
    typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0 ? reported : 0;
  if (version < WORKSHOP_CONTRACT_MIN_SUPPORTED) return "workshop-too-old";
  if (version > WORKSHOP_CONTRACT_VERSION) return "alstead-too-old";
  return "compatible";
}

/* ------------------------------------------------------------------------------------------ */
/* 1–2. Environment descriptor                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Where a Workshop server publishes its descriptor (public, CORS-open, no credentials). */
export const DESCRIPTOR_PATH = "/.well-known/alstead-workshop/environment" as const;

/** The path from the T3 Code fork point. Still served by Workshop; asked only as a fallback. */
export const LEGACY_DESCRIPTOR_PATH = "/.well-known/t3/environment" as const;

/**
 * The descriptor fields Alstead reads. Workshop serves more; extra fields are ignored.
 * `environmentId` is required: without it the address is not treated as a Workshop computer.
 */
export type WorkshopEnvironmentDescriptor = {
  environmentId: string;
  label?: string;
  platform?: { os?: string; arch?: string };
  serverVersion?: string;
  orchestrationProtocolVersion?: number;
  /** Added in contract v1. */
  contractVersion?: number;
  capabilities?: Record<string, unknown>;
};

/* ------------------------------------------------------------------------------------------ */
/* 3–4. Pairing                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/** Pairing page path on a Workshop server: `<origin>/pair#token=…`. */
export const PAIRING_PATH = "/pair" as const;

/** Hash parameter that carries the one-time pairing token. Never sent to Alstead's servers. */
export const PAIRING_TOKEN_PARAM = "token" as const;

/** Query parameters of the hosted pairing form: `/pair?host=<origin>&label=<name>#token=…`. */
export const PAIRING_HOST_PARAM = "host" as const;
export const PAIRING_LABEL_PARAM = "label" as const;

/** A pairing code lasts about five minutes. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;

/** Default port of the desktop app's local server. Workshop picks another when it's taken. */
export const WORKSHOP_DEFAULT_PORT = 3773 as const;
export const WORKSHOP_DESKTOP_ORIGIN = `http://127.0.0.1:${WORKSHOP_DEFAULT_PORT}` as const;

/* ------------------------------------------------------------------------------------------ */
/* 5, 13. Embedding and the appearance protocol                                                 */
/* ------------------------------------------------------------------------------------------ */

/** Query parameter Alstead adds when it frames Workshop's web client: `?embed=alstead`. */
export const EMBED_PARAM = ["embed", "alstead"] as const;

/**
 * Host appearance protocol (window.postMessage between Alstead and a framed Workshop).
 * 1. The framed Workshop posts `{ type: APPEARANCE_READY_MESSAGE, version }` to its parent once
 *    it can apply a theme.
 * 2. Alstead answers with `{ type: APPEARANCE_MESSAGE, version, appearance }` and sends again
 *    whenever the desk's appearance changes.
 * Workshop must check `event.origin` against the Alstead origin it was framed by.
 */
export const APPEARANCE_MESSAGE = "alstead:appearance" as const;
export const APPEARANCE_READY_MESSAGE = "alstead:appearance-ready" as const;
export const APPEARANCE_PROTOCOL_VERSION = 1 as const;

export type AppearanceReadyMessage = {
  type: typeof APPEARANCE_READY_MESSAGE;
  version: typeof APPEARANCE_PROTOCOL_VERSION;
};

/* ------------------------------------------------------------------------------------------ */
/* 7. Alstead Connect tokens                                                                    */
/* ------------------------------------------------------------------------------------------ */

/** `aud` of every Connect token Alstead issues for the relay. */
export const CONNECT_AUDIENCE = "alstead-connect-relay" as const;

/** List, link and unlink computers; open any of the owner's tunnels. Native/CLI and same-origin. */
export const CONNECT_MANAGE_SCOPE = "connect:manage" as const;

/** One framed Workshop only. Always carries `eid`, the one environment it may open. */
export const CONNECT_FRAME_SCOPE = "connect:frame" as const;

export type ConnectScope = typeof CONNECT_MANAGE_SCOPE | typeof CONNECT_FRAME_SCOPE;

/** JWS header algorithm of Connect tokens. */
export const CONNECT_TOKEN_ALG = "EdDSA" as const;

/** Allowed access-token lifetimes, in seconds. */
export const CONNECT_ACCESS_TOKEN_SECONDS = [300, 900] as const;

/** Claims of a Connect access token. */
export type ConnectClaims = {
  iss: string;
  aud: typeof CONNECT_AUDIENCE;
  /** Alstead user id. */
  sub: string;
  /** Alstead workspace id. */
  wid: string;
  /** Alstead session id. */
  sid: string;
  scope: ConnectScope;
  /** Present on `connect:frame` tokens only. */
  eid?: string;
  jti: string;
  iat: number;
  exp: number;
};

/** Environment ids as Alstead accepts them (letters, digits, `_` and `-`, 1–128 characters). */
export const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/* ------------------------------------------------------------------------------------------ */
/* 8–9. Relay                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export const RELAY_LIST_ENVIRONMENTS_PATH = "/v1/environments" as const;
export const relayUnlinkEnvironmentPath = (environmentId: string) =>
  `/v1/client/environment-links/${encodeURIComponent(environmentId)}`;

export type RelayEnvironment = {
  environmentId: string;
  label: string;
  linkedAt: string;
  endpoint: { httpBaseUrl: string; providerKind: string };
};
export type RelayEnvironmentList = { environments: RelayEnvironment[] };

/**
 * @deprecated Retired on 7 Nov 2026 (option A): the relay no longer reads Alstead's database. It
 * asks `POST CONNECT_ALLOWANCE_PATH` instead (section 9a below). Kept only until the relay stops
 * importing it; remove it in the same change that removes the relay's last use.
 */
export const CONNECT_ALLOWANCE_SQL = "SELECT plane.connect_allowance($1::text)" as const;

/* ------------------------------------------------------------------------------------------ */
/* 9a. Relay → Alstead allowance service call (option A, 7 Nov 2026)                            */
/* ------------------------------------------------------------------------------------------ */

/**
 * How many remote computers an owner may have, asked by the relay at link, recovery and connect
 * time and in its five-minute downgrade sweep. Alstead answers from `plane.connect_allowance`
 * only; the relay database holds relay state only (D13) and never reaches Alstead's database.
 *
 * Request: `POST CONNECT_ALLOWANCE_PATH`, `Content-Type: application/json`, body
 * `ConnectAllowanceRequest` (exactly these three fields, at most CONNECT_ALLOWANCE_MAX_BODY_BYTES),
 * headers CONNECT_RELAY_KID_HEADER (which relay service key signed) and
 * CONNECT_RELAY_SIGNATURE_HEADER (base64url, unpadded, Ed25519 over
 * `connectAllowanceSigningInput(...)` with the exact body bytes sent).
 *
 * Response 200: `ConnectAllowanceResponse`. Anything else (any status, timeout or unparsable
 * body) means "no allowance" for a new admission; only an authoritative 200 with allowance 0 may
 * tear down an existing link.
 */
export const CONNECT_ALLOWANCE_PATH = "/api/connect/allowance" as const;
export const CONNECT_ALLOWANCE_METHOD = "POST" as const;

/** First line of every signed string. A new layout gets a new context, never a silent change. */
export const CONNECT_ALLOWANCE_SIGNATURE_CONTEXT = "alstead-connect-allowance-v1" as const;
export const CONNECT_RELAY_KID_HEADER = "Alstead-Relay-Kid" as const;
export const CONNECT_RELAY_SIGNATURE_HEADER = "Alstead-Relay-Signature" as const;

/** `iat` must be within this many seconds of Alstead's clock, either way. */
export const CONNECT_ALLOWANCE_FRESHNESS_SECONDS = 60;
/** How long the relay may cache one owner's answer. Alstead itself sends `no-store`. */
export const CONNECT_ALLOWANCE_MAX_AGE_SECONDS = 60;
export const CONNECT_ALLOWANCE_MAX_BODY_BYTES = 1024;

/** Relay service key ids: letters, digits, `_` and `-`, 1–64 characters. */
export const CONNECT_RELAY_KID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Owner ids (the Connect token's `sub`): letters, digits, `_` and `-`, 1–128 characters. */
export const CONNECT_ALLOWANCE_OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * Nonce: 16–32 random bytes, base64url without padding (22–43 characters). Alstead also requires
 * the canonical encoding (it must decode to 16–32 bytes and re-encode to the same text).
 */
export const CONNECT_ALLOWANCE_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,43}$/;
/** An unpadded base64url SHA-256 digest is 43 characters; an Ed25519 signature is 86. */
const BASE64URL_SHA256_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const CONNECT_RELAY_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;

export type ConnectAllowanceRequest = {
  owner_id: string;
  /** Unix seconds when the relay signed the request. */
  iat: number;
  nonce: string;
};

export type ConnectAllowanceResponse = {
  /** 1 admits one managed computer; 0 admits none. */
  allowance: 0 | 1;
  /** Seconds the relay may reuse this answer. */
  max_age: typeof CONNECT_ALLOWANCE_MAX_AGE_SECONDS;
};

/** Every `error` value the endpoint returns. Codes say which check failed, never why. */
export const CONNECT_ALLOWANCE_ERRORS = {
  /** 400: not JSON, wrong content type, missing, extra or malformed field. */
  invalidRequest: "invalid_request",
  /** 413: body over CONNECT_ALLOWANCE_MAX_BODY_BYTES. */
  payloadTooLarge: "payload_too_large",
  /** 401: kid missing or not pinned, signature missing, malformed or wrong. */
  invalidSignature: "invalid_signature",
  /** 401: a valid signature, but `iat` is outside the freshness window. */
  staleRequest: "stale_request",
  /** 401: a valid signature, but this nonce was already used. */
  replayedNonce: "replayed_nonce",
  /** 405: not POST. */
  methodNotAllowed: "method_not_allowed",
  /**
   * 429: the verified relay key's budget for this minute is spent. Only a correctly signed call
   * counts against it, so forged calls cannot cause this.
   */
  slowDown: "slow_down",
  /** 503: Connect is off, relay keys are not configured, or Alstead failed. */
  unavailable: "connect_unavailable",
} as const;

/**
 * The exact string the relay signs and Alstead verifies:
 *
 *     alstead-connect-allowance-v1\n<METHOD>\n<PATH>\n<iat>\n<nonce>\n<base64url(sha256(rawBody))>
 *
 * No trailing newline. `bodySha256` is the unpadded base64url SHA-256 of the exact body bytes
 * sent (the relay computes it with WebCrypto; this file stays free of runtime APIs). Each part is
 * checked so that no value can smuggle a newline and shift the fields.
 */
export function connectAllowanceSigningInput(parts: {
  method: string;
  path: string;
  iat: number;
  nonce: string;
  bodySha256: string;
}): string {
  if (!/^[A-Z]{1,16}$/.test(parts.method)) throw new TypeError("method");
  if (!/^\/[\x21-\x7E]{0,255}$/.test(parts.path)) throw new TypeError("path");
  if (!Number.isSafeInteger(parts.iat) || parts.iat < 0) throw new TypeError("iat");
  if (!CONNECT_ALLOWANCE_NONCE_PATTERN.test(parts.nonce)) throw new TypeError("nonce");
  if (!BASE64URL_SHA256_PATTERN.test(parts.bodySha256)) throw new TypeError("bodySha256");
  return [
    CONNECT_ALLOWANCE_SIGNATURE_CONTEXT,
    parts.method,
    parts.path,
    String(parts.iat),
    parts.nonce,
    parts.bodySha256,
  ].join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* 14. Update feed                                                                              */
/* ------------------------------------------------------------------------------------------ */

/** electron-updater's macOS manifest on Alstead's server. Its `version:` line is the release. */
export const UPDATE_FEED_MAC_MANIFEST_PATH = "/workshop-updates/latest-mac.yml" as const;

/* ------------------------------------------------------------------------------------------ */
/* Vocabulary (user-visible words, from the 1 Nov shared vocabulary draft)                      */
/* ------------------------------------------------------------------------------------------ */

export const TERMS = {
  product: "Alstead",
  desktopApp: "Alstead Workshop",
  /** Alstead: a principal with its own scoped key that acts through Alstead. */
  agent: "Agent",
  /** Workshop: one conversation with one provider in one project on one computer. */
  thread: "Thread",
  /** Workshop: the coding agent a thread runs on (Claude Code, Codex, Cursor, Grok, ...). */
  provider: "Provider",
  /** A machine that runs Workshop and that you added to Alstead. Never "environment" in UI. */
  computer: "Computer",
  project: "Project",
  /** The Alstead account scope. In Workshop, the git thing is a "worktree". */
  workspace: "Workspace",
  needsYou: "Needs you",
  finished: "Finished",
  working: "Working",
  /** Workshop's per-thread setting: Supervised, Auto-accept edits, Auto, Full access. */
  permissionMode: "Permission mode",
  pairingCode: "Pairing code",
  signIn: "Sign in with Alstead",
  /** The Personal-plan relay. Not "tunnel", "relay" or "Connect" in user copy. */
  managedRemoteAccess: "Managed remote access",
  memory: "Memory",
  /** Alstead's append-only record. Workshop's local event log is not a ledger. */
  ledger: "Ledger",
  /** Alstead: your own API key for a model vendor. */
  modelKey: "Model key",
} as const;

/** Workshop's permission modes, least to most access, as labelled in Workshop 1.1.0. */
export const PERMISSION_MODES = ["Supervised", "Auto-accept edits", "Auto", "Full access"] as const;

/** Names that must not appear in user-visible text of either product. */
export const RETIRED_NAMES = ["Haven", "Maven", "T3 Code", "Bezalel", "Harbor", "Quill"] as const;
