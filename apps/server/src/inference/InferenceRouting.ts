/**
 * InferenceRouting — which registered servers a gateway request may go to, in order.
 *
 * The credential's own server always goes first. Its configured fallback is the only other
 * candidate, and only for a request that demonstrably never reached the primary: the registry
 * does not report the primary ready, or connecting to it failed before any request bytes were
 * sent. A busy primary queues as usual; the fallback is never overflow. The fallback must serve
 * the same model, route the protocol, and fit the request in its served context window. A
 * Responses request continuing a `previous_response_id` stays on the server that issued it, or
 * fails clearly. Nothing here ever routes to a cloud provider.
 *
 * @module inference/InferenceRouting
 */
import type {
  InferenceApiProtocol,
  InferenceServerConfig,
  InferenceServerId,
  InferenceServerSnapshot,
  LoadedLocalModel,
  ServerSettings,
  UnifiedMemoryTelemetry,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Settings from "../serverSettings.ts";
import { evaluateMemoryFitGuardrail, type MemoryFitVerdict } from "./InferenceAdmission.ts";
import * as InferenceServerRegistry from "./InferenceServerRegistry.ts";

const MAX_RESPONSE_AFFINITIES = 4_096;

export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
export const DEFAULT_CIRCUIT_PROBE_TIMEOUT_MS = 60_000;
export const DEFAULT_CIRCUIT_MAX_ENTRIES = 512;

// Connection-phase failures: the request never left this machine, so another server may take it.
const PRE_DISPATCH_CODES = new Set([
  "ECONNREFUSED",
  ...InferenceServerRegistry.DNS_ERROR_CODES,
  "EHOSTUNREACH",
  "ENETUNREACH",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

// Connection-timeout failures where the TCP/connect handshake never completed (safe to failover).
const CONNECT_TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);

// Transient transport-level failures that count toward the per-server circuit breaker.
const TRANSIENT_TRANSPORT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
]);

const TRANSIENT_FAILOVER_STATUSES = new Set([429, 502, 503, 504]);

const OOM_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /model requires more system memory/i,
  /cuda out of memory/i,
  /\bout of memory\b/i,
  /\booms?\b.*(?:gpu|vram|metal|cuda|memory)/i,
  /\bmetal\b.*(?:out of memory|failed to allocate|insufficient|oom|memory|buffer|error)/i,
  /\bggml_metal\b.*(?:error|failed|alloc)/i,
  /insufficient (?:system |gpu |vram )?memory/i,
  /failed to allocate (?:kv|memory|buffer|tensor|vram)/i,
];

const USAGE_LIMIT_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /usage_limit_exhausted/i,
  /rate_limit_exceeded/i,
  /insufficient_quota/i,
  /quota_exceeded/i,
  /too many requests/i,
  /\busage limit\b/i,
  /\brate limit\b/i,
];

export type FailoverReason =
  | "usage_limit"
  | "oom"
  | "upstream_unavailable"
  | "connect_error"
  | "circuit_open"
  | "server_not_ready";

function findErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.trim() !== "") return code;
    const next = current as { readonly cause?: unknown; readonly reason?: unknown };
    current = next.reason ?? next.cause;
  }
  return undefined;
}

/** True only when the cause chain shows the connection itself failed, before any request bytes. */
export function isPreDispatchFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && PRE_DISPATCH_CODES.has(code)) return true;
    const next = current as { readonly cause?: unknown; readonly reason?: unknown };
    current = next.reason ?? next.cause;
  }
  return false;
}

/** True when the cause chain shows a connect-phase timeout before request bytes were sent. */
export function isConnectTimeoutFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && CONNECT_TIMEOUT_CODES.has(code)) return true;
    const next = current as { readonly cause?: unknown; readonly reason?: unknown };
    current = next.reason ?? next.cause;
  }
  return false;
}

/** True when the cause chain shows a transient transport failure (timeouts, broken pipe, reset). */
export function isTransientTransportFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_TRANSPORT_CODES.has(code)) return true;
    const next = current as { readonly cause?: unknown; readonly reason?: unknown };
    current = next.reason ?? next.cause;
  }
  return false;
}

/** True when an upstream HTTP 500 error body indicates a local OOM / VRAM / Metal allocation failure. */
export function isOomErrorBody(body: string): boolean {
  if (!body.trim()) return false;
  return OOM_ERROR_PATTERNS.some((pattern) => pattern.test(body));
}

/** True when an upstream error body indicates a provider usage-limit / rate-limit / quota exhaustion. */
export function isUsageLimitErrorBody(body: string): boolean {
  if (!body.trim()) return false;
  return USAGE_LIMIT_ERROR_PATTERNS.some((pattern) => pattern.test(body));
}

/** Classifies why a pre-header failover occurred for structured headers and receipts. */
export function classifyFailoverReason(input: {
  readonly status?: number;
  readonly errorBody?: string;
  readonly error?: unknown;
}): FailoverReason | null {
  if (input.status === 429) {
    return "usage_limit";
  }
  if (
    input.status !== undefined &&
    (input.status === 402 || input.status === 500 || input.status === 503) &&
    input.errorBody !== undefined &&
    isUsageLimitErrorBody(input.errorBody)
  ) {
    return "usage_limit";
  }
  if (input.status === 500 && input.errorBody !== undefined && isOomErrorBody(input.errorBody)) {
    return "oom";
  }
  if (input.status === 502 || input.status === 503 || input.status === 504) {
    return "upstream_unavailable";
  }
  if (
    input.error !== undefined &&
    (isPreDispatchFailure(input.error) || isConnectTimeoutFailure(input.error))
  ) {
    return "connect_error";
  }
  return null;
}

/**
 * True when an upstream HTTP status (and optional error body for HTTP 500) is eligible for
 * automatic pre-header failover to the next healthy compatible server/model.
 */
export function isTransientFailoverStatus(status: number, errorBody?: string): boolean {
  if (TRANSIENT_FAILOVER_STATUSES.has(status)) return true;
  if (status === 500 && errorBody !== undefined) {
    return isOomErrorBody(errorBody) || isUsageLimitErrorBody(errorBody);
  }
  return false;
}

export type CircuitState = "closed" | "open" | "half-open";
export type CircuitFailureKind = "transport" | "transient_http" | "oom";

export interface CircuitSnapshot {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly openedAtMs: number | null;
  readonly nextProbeAtMs: number | null;
  readonly lastFailureKind: CircuitFailureKind | null;
}

export interface CircuitAttemptDecision {
  readonly allowed: boolean;
  readonly state: CircuitState;
  readonly halfOpenProbe: boolean;
}

interface CircuitEntry {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  probeInFlight: boolean;
  probeStartedAtMs: number | null;
  lastFailureKind: CircuitFailureKind | null;
}

export interface InferenceCircuitBreaker {
  /** Read-only eligibility check; never mutates `probeInFlight`. Safe to call inside `plan()`. */
  readonly isAllowed: (key: string, nowMs?: number) => CircuitAttemptDecision;
  /** Claims a half-open probe slot if the circuit is due for probing; pair with `releaseProbe` or `recordSuccess`/`recordFailure`. */
  readonly claimProbe: (key: string, nowMs?: number) => CircuitAttemptDecision;
  /** Releases an in-flight half-open probe if the attempt aborted before reaching a terminal success/failure. */
  readonly releaseProbe: (key: string, nowMs?: number) => void;
  /** Backwards-compatible alias for `claimProbe`. */
  readonly canAttempt: (key: string, nowMs?: number) => CircuitAttemptDecision;
  readonly recordSuccess: (key: string, nowMs?: number) => void;
  readonly recordFailure: (
    key: string,
    kind: CircuitFailureKind,
    nowMs?: number,
    options?: { readonly immediate?: boolean },
  ) => CircuitSnapshot;
  readonly getState: (key: string, nowMs?: number) => CircuitSnapshot;
  readonly size: () => number;
  readonly reset: (key?: string) => void;
}

export interface CircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly probeTimeoutMs?: number;
  readonly maxEntries?: number;
  readonly nowMs?: () => number;
}

/**
 * Deterministic per-server / per-model circuit breaker with half-open single-probe recovery,
 * bounded LRU map eviction, probe-lease release on abort/interruption, and safety probe TTL.
 * Accepts an injected clock (`nowMs`) or explicit timestamp argument for zero-sleep unit tests.
 */
export function createInferenceCircuitBreaker(
  options: CircuitBreakerOptions = {},
): InferenceCircuitBreaker {
  const failureThreshold = Math.max(
    1,
    Math.floor(options.failureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD),
  );
  const cooldownMs = Math.max(1, Math.floor(options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS));
  const probeTimeoutMs = Math.max(
    1,
    Math.floor(options.probeTimeoutMs ?? DEFAULT_CIRCUIT_PROBE_TIMEOUT_MS),
  );
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_CIRCUIT_MAX_ENTRIES));
  // @effect-diagnostics-next-line globalDate:off - accepts injected clock and falls back to wall-clock outside Effect.
  const clock = options.nowMs ?? (() => Date.now());
  const entries = new Map<string, CircuitEntry>();

  const touchSet = (key: string, entry: CircuitEntry): void => {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  const isProbeExpired = (entry: CircuitEntry, now: number): boolean =>
    entry.probeInFlight &&
    entry.probeStartedAtMs !== null &&
    now >= entry.probeStartedAtMs + probeTimeoutMs;

  const toSnapshot = (entry: CircuitEntry | undefined, now: number): CircuitSnapshot => {
    if (entry === undefined) {
      return {
        state: "closed",
        consecutiveFailures: 0,
        openedAtMs: null,
        nextProbeAtMs: null,
        lastFailureKind: null,
      };
    }
    const effectiveState: CircuitState =
      entry.state === "open" && entry.openedAtMs !== null && now >= entry.openedAtMs + cooldownMs
        ? "half-open"
        : entry.state;
    return {
      state: effectiveState,
      consecutiveFailures: entry.consecutiveFailures,
      openedAtMs: entry.openedAtMs,
      nextProbeAtMs:
        entry.state === "open" && entry.openedAtMs !== null ? entry.openedAtMs + cooldownMs : null,
      lastFailureKind: entry.lastFailureKind,
    };
  };

  const isAllowed = (key: string, nowMs?: number): CircuitAttemptDecision => {
    const now = nowMs ?? clock();
    const entry = entries.get(key);
    if (entry === undefined || entry.state === "closed") {
      return { allowed: true, state: "closed", halfOpenProbe: false };
    }
    if (entry.state === "open") {
      if (entry.openedAtMs !== null && now >= entry.openedAtMs + cooldownMs) {
        return { allowed: true, state: "half-open", halfOpenProbe: true };
      }
      return { allowed: false, state: "open", halfOpenProbe: false };
    }
    if (!entry.probeInFlight || isProbeExpired(entry, now)) {
      return { allowed: true, state: "half-open", halfOpenProbe: true };
    }
    return { allowed: false, state: "half-open", halfOpenProbe: false };
  };

  const claimProbe = (key: string, nowMs?: number): CircuitAttemptDecision => {
    const now = nowMs ?? clock();
    const entry = entries.get(key);
    if (entry === undefined || entry.state === "closed") {
      return { allowed: true, state: "closed", halfOpenProbe: false };
    }
    if (entry.state === "open") {
      if (entry.openedAtMs !== null && now >= entry.openedAtMs + cooldownMs) {
        entry.state = "half-open";
        entry.probeInFlight = true;
        entry.probeStartedAtMs = now;
        touchSet(key, entry);
        return { allowed: true, state: "half-open", halfOpenProbe: true };
      }
      return { allowed: false, state: "open", halfOpenProbe: false };
    }
    // half-open: allow only one concurrent probe (or reclaim if prior probe exceeded safety TTL).
    if (!entry.probeInFlight || isProbeExpired(entry, now)) {
      entry.probeInFlight = true;
      entry.probeStartedAtMs = now;
      touchSet(key, entry);
      return { allowed: true, state: "half-open", halfOpenProbe: true };
    }
    return { allowed: false, state: "half-open", halfOpenProbe: false };
  };

  const releaseProbe = (key: string): void => {
    const entry = entries.get(key);
    if (entry === undefined) return;
    if (entry.state === "half-open" && entry.probeInFlight) {
      entry.probeInFlight = false;
      entry.probeStartedAtMs = null;
    }
  };

  const recordSuccess = (key: string): void => {
    entries.delete(key);
  };

  const recordFailure = (
    key: string,
    kind: CircuitFailureKind,
    nowMs?: number,
    failureOptions?: { readonly immediate?: boolean },
  ): CircuitSnapshot => {
    const now = nowMs ?? clock();
    const entry: CircuitEntry = entries.get(key) ?? {
      state: "closed",
      consecutiveFailures: 0,
      openedAtMs: null,
      probeInFlight: false,
      probeStartedAtMs: null,
      lastFailureKind: null,
    };
    entry.consecutiveFailures += 1;
    entry.lastFailureKind = kind;
    if (
      entry.state === "half-open" ||
      failureOptions?.immediate === true ||
      entry.consecutiveFailures >= failureThreshold
    ) {
      entry.state = "open";
      entry.openedAtMs = now;
      entry.probeInFlight = false;
      entry.probeStartedAtMs = null;
    }
    touchSet(key, entry);
    return toSnapshot(entry, now);
  };

  const getState = (key: string, nowMs?: number): CircuitSnapshot =>
    toSnapshot(entries.get(key), nowMs ?? clock());

  const size = (): number => entries.size;

  const reset = (key?: string): void => {
    if (key === undefined) entries.clear();
    else entries.delete(key);
  };

  return {
    isAllowed,
    claimProbe,
    releaseProbe,
    canAttempt: claimProbe,
    recordSuccess,
    recordFailure,
    getState,
    size,
    reset,
  };
}

export const serverCircuitKey = (serverId: InferenceServerId): string => `server:${serverId}`;
export const modelCircuitKey = (serverId: InferenceServerId, model: string): string =>
  `model:${serverId}::${model}`;

export class InferenceRoutingError extends Schema.TaggedError<InferenceRoutingError>()(
  "InferenceRoutingError",
  {
    reason: Schema.Literals(["not_registered", "affinity_unavailable"]),
    message: Schema.String,
  },
) {}

export interface RouteTarget {
  readonly serverId: InferenceServerId;
  readonly base: string;
  readonly apiKey: string;
  /** Per the registry; a target that is not ready is skipped when another follows it. */
  readonly ready: boolean;
  /** The credential's server, when this target is another one. */
  readonly fallbackFrom: InferenceServerId | null;
}

export interface RouteRequest {
  /** The server the credential is for. */
  readonly primary: InferenceServerId;
  /** The primary's settings when the credential was issued, used instead of its current ones. */
  readonly pinned: InferenceServerConfig;
  readonly protocol: InferenceApiProtocol;
  readonly model: string;
  readonly previousResponseId?: string | undefined;
  /** Estimated prompt plus reserved output, for the fallback's context window. */
  readonly contextTokens: number;
}

export interface LocalCapacityCandidateInput {
  readonly snapshots: ReadonlyArray<InferenceServerSnapshot>;
  readonly memory: UnifiedMemoryTelemetry;
  readonly loadedModels: ReadonlyArray<LoadedLocalModel>;
  readonly preferredModelId?: string;
  readonly requiredContextTokens?: number;
  readonly requireVision?: boolean;
  readonly isAllowed?: (serverId: InferenceServerId, modelId: string) => boolean;
}

export interface LocalCapacityCandidate {
  readonly serverId: InferenceServerId;
  readonly modelId: string;
  readonly alreadyResident: boolean;
  readonly queueDepth: number;
  readonly verdict: MemoryFitVerdict;
  readonly score: number;
}

/**
 * Pure capacity-aware ranking across local inference servers on this host.
 * Prefers: fit=true > verdict="allow" > alreadyResident > lower queueDepth > higher headroom.
 */
export function rankLocalCapacityCandidates(
  input: LocalCapacityCandidateInput,
): ReadonlyArray<LocalCapacityCandidate> {
  const residentKeys = new Set(
    input.loadedModels.map((item) => `${item.serverId}\u0000${item.modelId}`),
  );
  const candidates: Array<LocalCapacityCandidate> = [];

  for (const server of input.snapshots) {
    if (!server.enabled || server.status !== "ready") continue;
    const queueDepth =
      (server.load?.running ?? 0) +
      (server.load?.waiting ?? 0) +
      (server.gatewayQueue?.waiting.length ?? 0);

    for (const model of server.models) {
      if (input.preferredModelId !== undefined && model.id !== input.preferredModelId) {
        continue;
      }
      if (input.requireVision === true && model.capabilities?.image?.supported !== true) {
        continue;
      }
      if (input.isAllowed !== undefined && !input.isAllowed(server.id, model.id)) {
        continue;
      }
      const alreadyResident = residentKeys.has(`${server.id}\u0000${model.id}`);
      const verdict = evaluateMemoryFitGuardrail({
        model,
        memory: input.memory,
        ...(input.requiredContextTokens !== undefined
          ? { contextTokens: input.requiredContextTokens }
          : {}),
        alreadyResident,
      });

      const verdictScore = verdict.action === "allow" ? 1_000 : verdict.action === "warn" ? 300 : 0;
      const residencyBonus = alreadyResident ? 250 : 0;
      const queuePenalty = queueDepth * 60;
      const headroomBonus = Math.min(
        200,
        Math.max(-200, verdict.availableHeadroomGb - verdict.estimatedRequiredGb),
      );
      const score = Number(
        (verdictScore + residencyBonus + headroomBonus - queuePenalty).toFixed(2),
      );

      candidates.push({
        serverId: server.id,
        modelId: model.id,
        alreadyResident,
        queueDepth,
        verdict,
        score,
      });
    }
  }

  return candidates.toSorted((a, b) => b.score - a.score);
}

export class InferenceRouting extends Context.Service<
  InferenceRouting,
  {
    /** Servers to try in order; later ones only take requests that never reached earlier ones. */
    readonly plan: (
      request: RouteRequest,
    ) => Effect.Effect<ReadonlyArray<RouteTarget>, InferenceRoutingError>;
    readonly rememberResponse: (
      responseId: string,
      serverId: InferenceServerId,
    ) => Effect.Effect<void>;
    /** Claims a half-open probe lease for actual dispatch and ALWAYS releases it when the scope closes. */
    readonly acquireProbeLease?: (
      serverId: InferenceServerId,
      model?: string,
    ) => Effect.Effect<boolean, never, Scope.Scope>;
    /** Records a healthy response for circuit-breaker recovery (server and optional model). */
    readonly recordSuccess?: (serverId: InferenceServerId, model?: string) => Effect.Effect<void>;
    /** Records a transient or OOM failure against the server (or server+model) circuit breaker. */
    readonly recordFailure?: (
      serverId: InferenceServerId,
      kind: CircuitFailureKind,
      model?: string,
    ) => Effect.Effect<CircuitSnapshot>;
    /** Returns the current circuit-breaker state for a server or server+model. */
    readonly circuitState?: (
      serverId: InferenceServerId,
      model?: string,
    ) => Effect.Effect<CircuitSnapshot>;
    /** Ranks ready local server/model candidates by live memory headroom, residency, and circuit health. */
    readonly rankCapacityCandidates?: (input: {
      readonly memory: UnifiedMemoryTelemetry;
      readonly loadedModels: ReadonlyArray<LoadedLocalModel>;
      readonly preferredModelId?: string;
      readonly requiredContextTokens?: number;
      readonly requireVision?: boolean;
    }) => Effect.Effect<ReadonlyArray<LocalCapacityCandidate>>;
  }
>()("@alstead/server/inference/InferenceRouting") {}

/** Insertion-ordered, so re-inserting refreshes an entry and the first key is the oldest. */
const bounded = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V, limit: number) => {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  while (next.size > limit) next.delete(next.keys().next().value!);
  return next;
};

export const makeWith = (options: Omit<CircuitBreakerOptions, "nowMs"> = {}) =>
  Effect.gen(function* () {
    const settingsService = yield* Settings.ServerSettingsService;
    const registry = yield* InferenceServerRegistry.InferenceServerRegistry;
    const responses = yield* Ref.make(new Map<string, InferenceServerId>());
    const breaker = createInferenceCircuitBreaker(options);

    // Strictly read-only inside plan(): NEVER mutates probeInFlight for unattempted fallback targets.
    const isCircuitAllowed = (serverId: InferenceServerId, model: string, now: number): boolean => {
      const serverDecision = breaker.isAllowed(serverCircuitKey(serverId), now);
      if (!serverDecision.allowed) return false;
      const modelDecision = breaker.isAllowed(modelCircuitKey(serverId, model), now);
      return modelDecision.allowed;
    };

    const plan = Effect.fn("InferenceRouting.plan")(function* (request: RouteRequest) {
      const now = yield* Clock.currentTimeMillis;
      const settings = yield* settingsService.getSettings.pipe(
        Effect.map((current) => current.inferenceServers),
        Effect.orElseSucceed((): ServerSettings["inferenceServers"] => ({})),
      );
      const snapshots = yield* registry.current;
      const snapshotOf = (id: InferenceServerId) =>
        snapshots.find((candidate) => candidate.id === id);
      const ready = (id: InferenceServerId) => snapshotOf(id)?.status === "ready";

      const live = settings[request.primary];
      // The registry probes the current settings, which say nothing about a moved or disabled pin.
      const pinnedProbed =
        live?.enabled === true && InferenceServerRegistry.routesAlike(request.pinned, live);
      const target = (serverId: InferenceServerId): Option.Option<RouteTarget> => {
        const isPrimary = serverId === request.primary;
        const config = isPrimary ? request.pinned : settings[serverId];
        const endpoint =
          config !== undefined && (isPrimary || config.enabled)
            ? parseEndpoint(config.baseUrl)
            : undefined;
        if (config === undefined || endpoint === undefined) return Option.none();
        return Option.some({
          serverId,
          base: endpoint,
          apiKey: config.apiKey.trim(),
          ready: isPrimary && !pinnedProbed ? true : ready(serverId),
          fallbackFrom: serverId === request.primary ? null : request.primary,
        });
      };

      const primary = target(request.primary);
      if (Option.isNone(primary)) {
        return yield* new InferenceRoutingError({
          reason: "not_registered",
          message: "This model server is off or not registered.",
        });
      }
      const fallbackId = request.pinned.fallbackServerId;
      const allowed = (id: InferenceServerId | undefined) =>
        id === request.primary || (id !== undefined && id === fallbackId);

      if (request.previousResponseId !== undefined) {
        const issuer = (yield* Ref.get(responses)).get(request.previousResponseId);
        // An id this gateway did not see stays on the credential's server, never a fallback.
        if (!allowed(issuer)) return [primary.value];
        const pinned = target(issuer!);
        if (Option.isNone(pinned) || !pinned.value.ready) {
          return yield* new InferenceRoutingError({
            reason: "affinity_unavailable",
            message: `The previous response lives on model server "${issuer}", which is not available; it cannot continue on another server.`,
          });
        }
        return [pinned.value];
      }

      const fallbackModel =
        fallbackId === undefined
          ? undefined
          : snapshotOf(fallbackId)?.models.find((model) => model.id === request.model);
      const fallbackCandidate =
        fallbackId !== undefined &&
        fallbackId !== request.primary &&
        ready(fallbackId) &&
        fallbackModel !== undefined &&
        snapshotOf(fallbackId)?.apiProtocols?.includes(request.protocol) === true &&
        (fallbackModel.servedContextWindow === undefined ||
          fallbackModel.servedContextWindow >= request.contextTokens)
          ? Option.getOrUndefined(target(fallbackId))
          : undefined;

      const primaryCircuitOk = isCircuitAllowed(request.primary, request.model, now);
      const fallback =
        fallbackCandidate !== undefined &&
        isCircuitAllowed(fallbackCandidate.serverId, request.model, now)
          ? fallbackCandidate
          : undefined;

      if (fallback === undefined) {
        return [primary.value];
      }
      // If the primary's circuit is open (not due for a half-open probe), route straight to the
      // healthy fallback by marking primary not-ready so the gateway skips it without stalling.
      const primaryTarget: RouteTarget = primaryCircuitOk
        ? primary.value
        : { ...primary.value, ready: false };
      return [primaryTarget, fallback];
    });

    const rememberResponse = Effect.fn("InferenceRouting.rememberResponse")(function* (
      responseId: string,
      serverId: InferenceServerId,
    ) {
      yield* Ref.update(responses, (all) =>
        bounded(all, responseId, serverId, MAX_RESPONSE_AFFINITIES),
      );
    });

    const acquireProbeLease = (
      serverId: InferenceServerId,
      model?: string,
    ): Effect.Effect<boolean, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const srvKey = serverCircuitKey(serverId);
          const srvClaim = breaker.claimProbe(srvKey, now);
          if (!srvClaim.allowed) {
            return { allowed: false, claimedKeys: [] as Array<string> };
          }
          const claimedKeys: Array<string> = srvClaim.halfOpenProbe ? [srvKey] : [];
          if (model !== undefined) {
            const mdlKey = modelCircuitKey(serverId, model);
            const mdlClaim = breaker.claimProbe(mdlKey, now);
            if (!mdlClaim.allowed) {
              for (const k of claimedKeys) breaker.releaseProbe(k, now);
              return { allowed: false, claimedKeys: [] as Array<string> };
            }
            if (mdlClaim.halfOpenProbe) claimedKeys.push(mdlKey);
          }
          return { allowed: true, claimedKeys };
        }),
        ({ claimedKeys }) =>
          Effect.sync(() => {
            for (const key of claimedKeys) {
              breaker.releaseProbe(key);
            }
          }),
      ).pipe(Effect.map(({ allowed }) => allowed));

    const recordSuccess = Effect.fn("InferenceRouting.recordSuccess")(function* (
      serverId: InferenceServerId,
      model?: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      breaker.recordSuccess(serverCircuitKey(serverId), now);
      if (model !== undefined) {
        breaker.recordSuccess(modelCircuitKey(serverId, model), now);
      }
    });

    const recordFailure = Effect.fn("InferenceRouting.recordFailure")(function* (
      serverId: InferenceServerId,
      kind: CircuitFailureKind,
      model?: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (kind === "oom" && model !== undefined) {
        // OOM is a deterministic hardware-capacity failure: isolate immediately on crash #1.
        return breaker.recordFailure(modelCircuitKey(serverId, model), kind, now, {
          immediate: true,
        });
      }
      return breaker.recordFailure(serverCircuitKey(serverId), kind, now);
    });

    const circuitState = Effect.fn("InferenceRouting.circuitState")(function* (
      serverId: InferenceServerId,
      model?: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const key =
        model !== undefined ? modelCircuitKey(serverId, model) : serverCircuitKey(serverId);
      return breaker.getState(key, now);
    });

    const rankCapacityCandidates = Effect.fn("InferenceRouting.rankCapacityCandidates")(
      function* (input: {
        readonly memory: UnifiedMemoryTelemetry;
        readonly loadedModels: ReadonlyArray<LoadedLocalModel>;
        readonly preferredModelId?: string;
        readonly requiredContextTokens?: number;
        readonly requireVision?: boolean;
      }) {
        const [now, snapshots] = yield* Effect.all([Clock.currentTimeMillis, registry.current], {
          concurrency: "unbounded",
        });
        return rankLocalCapacityCandidates({
          snapshots,
          memory: input.memory,
          loadedModels: input.loadedModels,
          ...(input.preferredModelId !== undefined
            ? { preferredModelId: input.preferredModelId }
            : {}),
          ...(input.requiredContextTokens !== undefined
            ? { requiredContextTokens: input.requiredContextTokens }
            : {}),
          ...(input.requireVision !== undefined ? { requireVision: input.requireVision } : {}),
          isAllowed: (serverId, modelId) => isCircuitAllowed(serverId, modelId, now),
        });
      },
    );

    return InferenceRouting.of({
      plan,
      rememberResponse,
      acquireProbeLease,
      recordSuccess,
      recordFailure,
      circuitState,
      rankCapacityCandidates,
    });
  });

const make = makeWith();

const parseEndpoint = (baseUrl: string) => {
  const endpoint = InferenceServerRegistry.parseBaseUrl(baseUrl);
  return "error" in endpoint ? undefined : endpoint.base;
};

export const layer = Layer.effect(InferenceRouting, make);
