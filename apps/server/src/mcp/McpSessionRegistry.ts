import {
  type InferenceServerConfig,
  type InferenceServerId,
  ProviderInstanceId,
  ThreadId,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@alstead/provider-core/server/mcpSession";
import type { McpToolProfile } from "@alstead/provider-core/server/mcpToolProfile";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /**
   * When false, the credential is minted without the "preview" capability so
   * the user's choice to withhold agent browser access holds everywhere the
   * token is honored (#7083). Defaults to full access.
   */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  /** Also mint a gateway credential bound to this server, revoked with the MCP one. */
  readonly inferenceServer?: PinnedInferenceServer;
  /** Which tools the credential is listed; unset or "full" is every tool. */
  readonly toolProfile?: McpToolProfile;
}

/** A server's settings when a credential was issued; the gateway keeps routing it there. */
export interface PinnedInferenceServer {
  readonly id: InferenceServerId;
  readonly config: InferenceServerConfig;
}

/**
 * Who holds an inference gateway credential. No thread means Workshop's own background work,
 * unless an instance holds it for a harness process that serves many threads.
 */
export interface InferenceCaller {
  readonly serverId: InferenceServerId;
  /**
   * The server's settings at issue, API key included: edits, relinks and disabling never move a
   * live credential; new sessions get new ones. Never log, trace or persist this.
   */
  readonly pinned: InferenceServerConfig;
  readonly threadId?: ThreadId;
  readonly providerSessionId?: string;
  readonly providerInstanceId?: ProviderInstanceId;
  /** Completes once the credential is revoked: its session stopped, or the server is shutting down. */
  readonly revoked: Effect.Effect<void>;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  /** Only inference credentials resolve here; MCP, OAuth, and session tokens never do. */
  readonly resolveInference: (rawToken: string) => Effect.Effect<InferenceCaller | undefined>;
  /**
   * For discovery and text generation processes; revoked when the scope closes. With an instance
   * it is for that instance's long-lived harness process and does not expire on its own.
   */
  readonly issueBackgroundInference: (
    server: PinnedInferenceServer,
    providerInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<McpProviderSession.InferenceGatewayCredential, never, Scope.Scope>;
  /**
   * Lets an instance's shared harness name the thread behind a request: the gateway asks
   * `threadOf` with the harness session id the request carries, until the scope closes.
   */
  readonly attributeHarnessSessions: (
    providerInstanceId: ProviderInstanceId,
    threadOf: (harnessSessionId: string) => ThreadId | undefined,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Only the instance's own harness answers, so a session id never crosses instances. */
  readonly harnessSessionThread: (
    providerInstanceId: ProviderInstanceId,
    harnessSessionId: string,
  ) => Effect.Effect<ThreadId | undefined>;
  /**
   * Completes when the thread's own gateway credential is revoked (its session stopped), so a
   * shared harness's request attributed to the thread stops with it. Undefined when the thread
   * holds no live gateway credential.
   */
  readonly threadInferenceRevoked: (
    threadId: ThreadId,
  ) => Effect.Effect<Effect.Effect<void> | undefined>;
  /**
   * Records a sign of life for every credential bound to `threadId`. Provider
   * turns call this so that a session which is plainly alive keeps its
   * credential even when it goes a long time without touching an MCP tool.
   */
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("@alstead/server/mcp/McpSessionRegistry") {}

/**
 * MCP credentials always belong to a provider session, so their scope has a thread. Inference
 * credentials resolve only at the gateway; each carries a signal its in-flight requests stop on.
 */
type CredentialRecord =
  | {
      readonly kind: "mcp";
      readonly tokenHash: string;
      readonly scope: McpInvocationContext.McpThreadInvocationScope;
      readonly lastAliveAt: number;
    }
  | {
      readonly kind: "inference";
      readonly tokenHash: string;
      readonly caller: Omit<InferenceCaller, "revoked">;
      readonly revoked: Deferred.Deferred<void>;
      readonly lastAliveAt: number;
      readonly expiresAt?: number;
    };

const threadOf = (record: CredentialRecord) =>
  record.kind === "mcp" ? record.scope.thread.threadId : record.caller.threadId;
const providerSessionOf = (record: CredentialRecord) =>
  record.kind === "mcp" ? record.scope.thread.providerSessionId : record.caller.providerSessionId;

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  readonly now?: () => number;
}

/**
 * How long a credential outlives the last sign of life from its provider
 * session.
 *
 * Liveness is refreshed both by MCP traffic and by `touch` on every provider
 * turn, so a session that is still doing work never expires no matter how long
 * it goes between browser tool calls. This window therefore only bounds
 * credentials whose session died without a clean stop — the normal paths
 * (`stopSession`, `stopAll`) revoke eagerly and do not wait for it.
 *
 * The bound matters because `/mcp` is mounted outside the environment auth
 * stack and is reachable on whatever host the server binds to, so this token is
 * the only thing guarding the `alstead` toolkits on a remote-reachable server.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** Discovery and text generation finish well inside this; their scope usually revokes sooner. */
const BACKGROUND_INFERENCE_TTL_MS = 15 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// A wildcard bind is reachable on loopback, which is where the provider
// subprocesses run; anything else is announced as the address it bound.
const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const crypto = yield* Crypto.Crypto;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  const currentTimeMillis = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";
  const gatewayBaseUrl = (serverId: InferenceServerId) =>
    `${endpoint.slice(0, -"/mcp".length)}/inference/${encodeURIComponent(serverId)}/v1`;

  const hashToken = (token: string) =>
    crypto
      .digest("SHA-256", new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  // An instance-held inference credential lives exactly as long as its harness process, whose
  // scope revokes it; an idle day must not take it from a process that cannot get a new one.
  // A thread's credential also names its instance but ages out with its session, as before.
  const isAlive = (record: CredentialRecord, timestamp: number) =>
    record.kind === "inference" &&
    record.caller.threadId === undefined &&
    record.caller.providerInstanceId !== undefined
      ? true
      : timestamp - record.lastAliveAt <= livenessWindowMs &&
        (record.kind !== "inference" ||
          record.expiresAt === undefined ||
          timestamp <= record.expiresAt);

  const pruneDead = (records: ReadonlyMap<string, CredentialRecord>, timestamp: number) => {
    const next = new Map(Array.from(records).filter(([, record]) => isAlive(record, timestamp)));
    return next.size === records.size ? records : next;
  };

  const mintToken = Effect.gen(function* () {
    const rawToken = yield* crypto.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
    return { rawToken, tokenHash: yield* hashToken(rawToken) };
  });

  const store = (record: CredentialRecord, timestamp: number) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(pruneDead(records, timestamp)).set(record.tokenHash, record),
    }));

  /** Removes matching records and stops the gateway requests their inference credentials carry. */
  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.modify(state, ({ records }) => {
      const removed = Array.from(records.values()).filter(predicate);
      if (removed.length === 0) return [removed, { records }] as const;
      const next = new Map(records);
      for (const record of removed) next.delete(record.tokenHash);
      return [removed, { records: next }] as const;
    }).pipe(
      Effect.flatMap((removed) =>
        Effect.forEach(
          removed,
          (record) =>
            record.kind === "inference" ? Deferred.succeed(record.revoked, undefined) : Effect.void,
          { discard: true },
        ),
      ),
    );

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAt = yield* currentTimeMillis;
      const providerSessionId = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      const { rawToken, tokenHash } = yield* mintToken;
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      // Only lean is recorded, so a full credential is the one issued before profiles existed.
      const lean = request.toolProfile === "lean";
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt,
        ...(lean ? { toolProfile: "lean" as const } : {}),
      };
      yield* store({ kind: "mcp", tokenHash, scope, lastAliveAt: issuedAt }, issuedAt);
      let inferenceGateway: McpProviderSession.InferenceGatewayCredential | undefined;
      const server = request.inferenceServer;
      if (server !== undefined) {
        const minted = yield* mintToken;
        yield* store(
          {
            kind: "inference",
            tokenHash: minted.tokenHash,
            caller: {
              serverId: server.id,
              pinned: server.config,
              threadId: scope.thread.threadId,
              providerSessionId,
              providerInstanceId: scope.thread.providerInstanceId,
            },
            revoked: yield* Deferred.make<void>(),
            lastAliveAt: issuedAt,
          },
          issuedAt,
        );
        inferenceGateway = {
          serverId: server.id,
          baseUrl: gatewayBaseUrl(server.id),
          token: minted.rawToken,
        };
      }
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
          ...(inferenceGateway === undefined ? {} : { inferenceGateway }),
          ...(lean ? { toolProfile: "lean" as const } : {}),
        },
      };
    },
  );

  const resolveRecord = Effect.fnUntraced(function* <K extends CredentialRecord["kind"]>(
    rawToken: string,
    kind: K,
  ) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const timestamp = yield* currentTimeMillis;
    return yield* SynchronizedRef.modify(state, ({ records }) => {
      const current = pruneDead(records, timestamp);
      const record = current.get(tokenHash);
      if (record === undefined || record.kind !== kind) {
        return [undefined, { records: current }] as const;
      }
      const next = new Map(current);
      next.set(tokenHash, { ...record, lastAliveAt: timestamp });
      return [record as Extract<CredentialRecord, { kind: K }>, { records: next }] as const;
    });
  });

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve")(
    function* (rawToken) {
      return (yield* resolveRecord(rawToken, "mcp"))?.scope;
    },
  );

  const resolveInference: McpSessionRegistryShape["resolveInference"] = Effect.fn(
    "McpSessionRegistry.resolveInference",
  )(function* (rawToken) {
    const record = yield* resolveRecord(rawToken, "inference");
    return record === undefined
      ? undefined
      : { ...record.caller, revoked: Deferred.await(record.revoked) };
  });

  const issueBackgroundInference: McpSessionRegistryShape["issueBackgroundInference"] = Effect.fn(
    "McpSessionRegistry.issueBackgroundInference",
  )(function* ({ id: serverId, config: pinned }, providerInstanceId) {
    const issuedAt = yield* currentTimeMillis;
    const minted = yield* Effect.acquireRelease(mintToken, ({ tokenHash }) =>
      revokeWhere((record) => record.tokenHash === tokenHash),
    );
    const revoked = yield* Deferred.make<void>();
    yield* store(
      {
        kind: "inference",
        tokenHash: minted.tokenHash,
        revoked,
        lastAliveAt: issuedAt,
        ...(providerInstanceId === undefined
          ? { caller: { serverId, pinned }, expiresAt: issuedAt + BACKGROUND_INFERENCE_TTL_MS }
          : { caller: { serverId, pinned, providerInstanceId } }),
      },
      issuedAt,
    );
    return { serverId, baseUrl: gatewayBaseUrl(serverId), token: minted.rawToken };
  });

  const harnessSessions = new Map<
    ProviderInstanceId,
    Set<(harnessSessionId: string) => ThreadId | undefined>
  >();
  const attributeHarnessSessions: McpSessionRegistryShape["attributeHarnessSessions"] = (
    providerInstanceId,
    lookup,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const held = harnessSessions.get(providerInstanceId) ?? new Set();
        held.add(lookup);
        harnessSessions.set(providerInstanceId, held);
      }),
      () =>
        Effect.sync(() => {
          const held = harnessSessions.get(providerInstanceId);
          held?.delete(lookup);
          if (held?.size === 0) harnessSessions.delete(providerInstanceId);
        }),
    );
  const harnessSessionThread: McpSessionRegistryShape["harnessSessionThread"] = (
    providerInstanceId,
    harnessSessionId,
  ) =>
    Effect.sync(() => {
      for (const lookup of harnessSessions.get(providerInstanceId) ?? []) {
        const threadId = lookup(harnessSessionId);
        if (threadId !== undefined) return threadId;
      }
      return undefined;
    });

  const threadInferenceRevoked: McpSessionRegistryShape["threadInferenceRevoked"] = (threadId) =>
    Effect.gen(function* () {
      const timestamp = yield* currentTimeMillis;
      const { records } = yield* SynchronizedRef.get(state);
      for (const record of records.values()) {
        if (
          record.kind === "inference" &&
          record.caller.threadId === threadId &&
          isAlive(record, timestamp)
        ) {
          return Deferred.await(record.revoked);
        }
      }
      return undefined;
    });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const timestamp = yield* currentTimeMillis;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const current = pruneDead(records, timestamp);
        const next = new Map(current);
        for (const [tokenHash, record] of current) {
          if (threadOf(record) === threadId) {
            next.set(tokenHash, { ...record, lastAliveAt: timestamp });
          }
        }
        return { records: next };
      });
    },
  );

  return McpSessionRegistry.of({
    issue,
    resolve,
    resolveInference,
    issueBackgroundInference,
    attributeHarnessSessions,
    harnessSessionThread,
    threadInferenceRevoked,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => providerSessionOf(record) === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => threadOf(record) === threadId);
    }),
    revokeAll: revokeWhere(() => true),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  // Shutdown revokes everything, which also stops gateway requests still running.
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }).pipe(Effect.andThen(registry.revokeAll)),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const issueActiveMcpCredential = (
  request: McpCredentialRequest,
): Effect.Effect<McpIssuedCredential | undefined> =>
  activeMcpSessionRegistry
    ? activeMcpSessionRegistry
        .revokeThread(request.threadId)
        .pipe(Effect.andThen(activeMcpSessionRegistry.issue(request)))
    : Effect.undefined;

/**
 * Refreshes the liveness of a thread's MCP credential. Called on every provider
 * turn so an active session is never mistaken for an abandoned one.
 */
export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

const revokeActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.revokeThread(threadId) : Effect.void;

const revokeAllActiveMcpCredentials = (): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.revokeAll : Effect.void;

/** Exposed for tests. */
export const __testing = {
  make: makeWithOptions,
};
