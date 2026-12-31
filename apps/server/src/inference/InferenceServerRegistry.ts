/**
 * InferenceServerRegistry — what the model servers a user registered in
 * `settings.inferenceServers` currently serve.
 *
 * Each enabled server is probed on startup (without blocking it), on every
 * settings change, on `server.refreshInferenceServers`, and on the provider
 * health interval while background work may run. A probe lists models from
 * the OpenAI-compatible `{baseUrl}/models`, then enriches what it can from
 * the same origin: Ollama's `/api/tags` and `/api/show` for context windows,
 * llama.cpp's `/slots`, and Prometheus `/metrics` for vLLM and llama.cpp
 * load, and confirms which generation protocols the base URL routes with an
 * empty POST each under the base path, which costs no generation. Enrichment
 * never downgrades a listed server. The inference gateway's own queue for a server rides on its
 * snapshot as `gatewayQueue`.
 *
 * Engine endpoints are asked only when the base URL is the origin or its
 * `/v1`; a base under another path (a proxy or gateway) gets only `/models`.
 * Bodies are read up to a byte cap, and model lists and `/api/show` calls per
 * probe are capped, so a misbehaving server cannot make a probe unbounded.
 *
 * The API key is sent as a bearer token only to the registered origin.
 * Redirects are not followed, and base URLs carrying credentials or a query
 * string are refused without a request. Snapshots never carry the key.
 * Nothing is persisted: like provider status, this re-derives on boot.
 *
 * @module inference/InferenceServerRegistry
 */
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type InferenceApiProtocol,
  type InferenceGatewayQueue,
  type InferenceServerConfig,
  InferenceServerId,
  type InferenceServerLoad,
  type InferenceServerModel,
  type InferenceServerSnapshot,
  inferenceServerBaseUrlProblem,
  kvCacheBytesPerToken,
  type ModelSelection,
  type ServerSettings,
  type UnloadLocalModelResult,
} from "@alstead/contracts";
import { resolveServerBackgroundActivitySettings } from "@alstead/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Settings from "../serverSettings.ts";
import * as InferenceImageVerdicts from "./InferenceImageVerdicts.ts";
import { namesThisComputer, readThisComputer } from "./thisComputer.ts";

export class InferenceServerRegistry extends Context.Service<
  InferenceServerRegistry,
  {
    readonly current: Effect.Effect<ReadonlyArray<InferenceServerSnapshot>>;
    /** The current set followed by every change, with repeats dropped. */
    readonly streamChanges: Stream.Stream<ReadonlyArray<InferenceServerSnapshot>>;
    /** Probes every enabled server, or only `id`, and returns every snapshot after it. Never fails. */
    readonly refresh: (
      id?: InferenceServerId,
    ) => Effect.Effect<ReadonlyArray<InferenceServerSnapshot>>;
    /**
     * The context window a linked, enabled, ready server serves for the selected model, matched
     * by exact id or a harness slug ending in `/<id>`. Undefined when unknown.
     */
    readonly servedContextWindow: (
      selection: Pick<ModelSelection, "instanceId" | "model">,
    ) => Effect.Effect<number | undefined>;
    /** The gateway's view of its own requests to `id`, carried on that server's snapshot. */
    readonly publishGatewayQueue: (
      id: InferenceServerId,
      queue: InferenceGatewayQueue,
    ) => Effect.Effect<void>;
    /**
     * Unloads a loaded local model from memory (Ollama `POST /api/generate` with `keep_alive: 0`)
     * to immediately free Unified RAM / VRAM. Never fails.
     */
    readonly unloadModel: (
      serverId: InferenceServerId,
      modelId: string,
    ) => Effect.Effect<UnloadLocalModelResult>;
  }
>()("@alstead/server/inference/InferenceServerRegistry") {}

export const PREFLIGHT_HEALTH_TIMEOUT = Duration.seconds(10);

const MODELS_TIMEOUT = Duration.seconds(5);
const ENRICHMENT_TIMEOUT = Duration.seconds(3);
// A misbehaving or hostile server cannot make a probe hold unbounded data.
export const LIST_MAX_BYTES = 2 * 1024 * 1024;
const ENRICHMENT_MAX_BYTES = 256 * 1024;
const MAX_MODELS = 500;
const MAX_OLLAMA_SHOWS_PER_PROBE = 16;

type Endpoint =
  | {
      readonly base: string;
      readonly origin: string;
      readonly display: string;
      /** The base is the origin or its /v1, so engine endpoints at the origin belong to it too. */
      readonly atRoot: boolean;
    }
  | { readonly error: string; readonly display: string };

/** Whether a credential pinned to `pinned` still routes where `current` would. */
export const routesAlike = (pinned: InferenceServerConfig, current: InferenceServerConfig) =>
  pinned.baseUrl === current.baseUrl &&
  pinned.apiKey === current.apiKey &&
  pinned.fallbackServerId === current.fallbackServerId;

export function parseBaseUrl(raw: string): Endpoint {
  const problem = inferenceServerBaseUrlProblem(raw);
  let url: URL | undefined;
  try {
    url = new URL(raw.trim());
  } catch {
    url = undefined;
  }
  const shown =
    url === undefined
      ? // Never show credentials someone pasted into an unparseable URL.
        raw.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@]*@/i, "$1")
      : `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  // Snapshots require a non-blank address; `x@` would otherwise show as nothing.
  const display = shown.trim() === "" ? "invalid address" : shown;
  if (problem !== undefined || url === undefined) {
    return { error: problem ?? "The address is not a valid URL.", display };
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { base: display, origin: url.origin, display, atRoot: path === "" || path === "/v1" };
}

/** Whether a registered address names this computer, so its hardware decides what fits there. */
function isOnThisComputer(baseUrl: string): boolean {
  try {
    return namesThisComputer(new URL(baseUrl.trim()).hostname, readThisComputer());
  } catch {
    return false;
  }
}

function displayNameOf(id: string, config: InferenceServerConfig): string {
  if (config.displayName) return config.displayName;
  try {
    return new URL(config.baseUrl).hostname || id;
  } catch {
    return id;
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const positiveInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

const nonEmptyStrings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value.flatMap((entry) =>
        typeof entry === "string" && entry.trim() !== "" ? [entry.trim()] : [],
      )
    : [];

const ModelList = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Unknown) }));
const decodeModelList = Schema.decodeUnknownOption(ModelList);
const OllamaTags = Schema.Struct({ models: Schema.Array(Schema.Unknown) });
export const isOllamaTags = Schema.is(OllamaTags);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function readModel(raw: unknown): InferenceServerModel | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim() === "") return undefined;
  const served = positiveInt(raw.context_length) ?? positiveInt(raw.max_model_len);
  // llama.cpp reports what the weights were trained for, not the --ctx-size it serves.
  const trained = isRecord(raw.meta) ? positiveInt(raw.meta.n_ctx_train) : undefined;
  const efforts = isRecord(raw.reasoning) ? nonEmptyStrings(raw.reasoning.supported_efforts) : [];
  return {
    id: raw.id.trim(),
    ...(served === undefined ? {} : { servedContextWindow: served }),
    ...(trained === undefined ? {} : { trainedContextWindow: trained }),
    ...(efforts.length === 0 ? {} : { reasoningEfforts: efforts }),
  };
}

/** Ollama's per-model facts: `num_ctx` is what it serves, `<arch>.context_length` what was trained. */
export function readOllamaShow(show: unknown): {
  readonly servedContextWindow?: number;
  readonly trainedContextWindow?: number;
  readonly kvCacheBytesPerToken?: number;
  readonly kvCacheWindowBytes?: number;
  readonly reasoningEfforts?: ReadonlyArray<string>;
  /** Whether `capabilities` lists "vision"; absent when Ollama does not list capabilities. */
  readonly vision?: boolean;
} {
  if (!isRecord(show)) return {};
  const vision = Array.isArray(show.capabilities)
    ? show.capabilities.includes("vision")
    : undefined;
  const thinking = Array.isArray(show.capabilities)
    ? show.capabilities.includes("thinking")
    : false;
  const info = isRecord(show.model_info) ? show.model_info : {};
  const architecture = info["general.architecture"];
  const field = (key: string) =>
    typeof architecture === "string" ? info[`${architecture}.${key}`] : undefined;
  const trained = positiveInt(field("context_length"));
  const numCtx =
    typeof show.parameters === "string"
      ? /^\s*num_ctx\s+(\d+)\s*$/m.exec(show.parameters)?.[1]
      : undefined;
  const served = numCtx === undefined ? undefined : positiveInt(Number(numCtx));
  const kv = typeof architecture === "string" ? readKvLayout(architecture, field) : undefined;
  return {
    ...(served === undefined ? {} : { servedContextWindow: served }),
    ...(trained === undefined ? {} : { trainedContextWindow: trained }),
    ...(kv === undefined ? {} : { kvCacheBytesPerToken: kv.perToken }),
    ...(kv === undefined || kv.windowBytes === 0 ? {} : { kvCacheWindowBytes: kv.windowBytes }),
    ...(thinking ? { reasoningEfforts: ["low", "medium", "high"] } : {}),
    ...(vision === undefined ? {} : { vision }),
  };
}

/**
 * How many of a model's layers attend over a sliding window, for architectures whose GGUF names the
 * window (`attention.sliding_window`) but not which layers use it. Their cache stops at the window.
 * gpt-oss alternates banded-window and dense layers (https://arxiv.org/abs/2508.10925); Gemma 2
 * interleaves local and global layers 1:1, Gemma 3 & Gemma 4 5:1, Qwen 3.5 / 3.6 / Qwen3Next 3:1
 * hybrid linear/sliding to global attention, and Mistral v0.1 uses sliding window on all layers.
 */
const SLIDING_LAYERS: Readonly<Record<string, (layers: number) => number>> = {
  "gpt-oss": (layers) => Math.ceil(layers / 2),
  gemma2: (layers) => Math.ceil(layers / 2),
  gemma3: (layers) => layers - Math.floor(layers / 6),
  gemma4: (layers) => layers - Math.floor(layers / 6),
  "qwen3.5": (layers) => layers - Math.floor(layers / 4),
  qwen35: (layers) => layers - Math.floor(layers / 4),
  "qwen3.6": (layers) => layers - Math.floor(layers / 4),
  qwen36: (layers) => layers - Math.floor(layers / 4),
  qwen3next: (layers) => layers - Math.floor(layers / 4),
  qwen3_next: (layers) => layers - Math.floor(layers / 4),
  mistral: (layers) => layers,
  mistral3: (layers) => layers - Math.floor(layers / 4),
  ministral: (layers) => layers - Math.floor(layers / 4),
};

/**
 * Hybrid linear/full-attention architectures (Qwen 3.5 / 3.6 / Qwen3Next) allocate token-scaling
 * KV cache only on every Nth layer (`full_attention_interval`, defaulting to 4); the remaining
 * linear-attention (Gated DeltaNet) layers keep constant recurrent state independent of sequence length.
 */
const HYBRID_FULL_ATTENTION_DEFAULT_INTERVAL: Readonly<Record<string, number>> = {
  "qwen3.5": 4,
  qwen35: 4,
  "qwen3.6": 4,
  qwen36: 4,
  qwen3next: 4,
  qwen3_next: 4,
};

/**
 * KV cache size from GGUF attention metadata, as Ollama's `model_info` lists it: bytes per token
 * of context in the layers that see all of it, and bytes the sliding-window layers keep at their
 * window. A head size missing from the metadata is the embedding width over the head count. A
 * model with a sliding window whose layers aren't known gets no figure, rather than one counting
 * every layer at full length, which would call models that fit too big.
 */
function readKvLayout(
  architecture: string,
  field: (key: string) => unknown,
): { readonly perToken: number; readonly windowBytes: number } | undefined {
  const layers = positiveInt(field("block_count"));
  const rawKvHeads = field("attention.head_count_kv");
  const kvHeads =
    typeof rawKvHeads === "number"
      ? rawKvHeads
      : Array.isArray(rawKvHeads) &&
          rawKvHeads.length > 0 &&
          rawKvHeads.every(
            (count) => typeof count === "number" && Number.isInteger(count) && count >= 0,
          )
        ? (rawKvHeads as ReadonlyArray<number>)
        : undefined;
  const heads = positiveInt(field("attention.head_count"));
  const embedding = positiveInt(field("embedding_length"));
  const headSize =
    heads !== undefined && embedding !== undefined && embedding % heads === 0
      ? embedding / heads
      : undefined;
  const keyLength = positiveInt(field("attention.key_length")) ?? headSize;
  const valueLength = positiveInt(field("attention.value_length")) ?? headSize;
  if (
    layers === undefined ||
    kvHeads === undefined ||
    keyLength === undefined ||
    valueLength === undefined
  ) {
    return undefined;
  }
  const archKey = architecture.trim().toLowerCase();
  const explicitFullInterval = positiveInt(field("full_attention_interval"));
  const window = field("attention.sliding_window");
  if (window === undefined || window === null || window === 0) {
    const fullInterval = explicitFullInterval ?? HYBRID_FULL_ATTENTION_DEFAULT_INTERVAL[archKey];
    if (fullInterval !== undefined && fullInterval > 1 && typeof kvHeads === "number") {
      const fullLayers = Math.max(1, Math.floor(layers / fullInterval));
      const perToken = kvCacheBytesPerToken({
        layers: fullLayers,
        kvHeads,
        keyLength,
        valueLength,
      });
      return perToken === undefined ? undefined : { perToken, windowBytes: 0 };
    }
    const perToken = kvCacheBytesPerToken({ layers, kvHeads, keyLength, valueLength });
    return perToken === undefined ? undefined : { perToken, windowBytes: 0 };
  }
  const windowTokens = positiveInt(window);
  const explicitPattern =
    positiveInt(field("attention.sliding_window_pattern")) ?? explicitFullInterval;
  const slidingLayers =
    (explicitPattern !== undefined && explicitPattern > 1
      ? layers - Math.floor(layers / explicitPattern)
      : undefined) ?? SLIDING_LAYERS[archKey]?.(layers);
  if (windowTokens === undefined || slidingLayers === undefined || typeof kvHeads !== "number") {
    return undefined;
  }
  const fullLayers = Math.max(0, layers - slidingLayers);
  const perToken =
    fullLayers === 0
      ? 0
      : kvCacheBytesPerToken({
          layers: fullLayers,
          kvHeads,
          keyLength,
          valueLength,
        });
  const slidingPerToken =
    slidingLayers === 0
      ? 0
      : kvCacheBytesPerToken({
          layers: slidingLayers,
          kvHeads,
          keyLength,
          valueLength,
        });
  if (perToken === undefined || slidingPerToken === undefined) return undefined;
  const windowBytes = slidingPerToken * windowTokens;
  return Number.isSafeInteger(windowBytes) ? { perToken, windowBytes } : undefined;
}

/** Each model's size on disk and quantization, as Ollama's `/api/tags` lists them, by name. */
export function readOllamaTagSizes(
  tags: typeof OllamaTags.Type,
): ReadonlyMap<string, { readonly sizeBytes?: number; readonly quantization?: string }> {
  return new Map(
    tags.models.slice(0, MAX_MODELS).flatMap((raw) => {
      if (!isRecord(raw) || typeof raw.name !== "string") return [];
      const size = positiveInt(raw.size);
      const quantization =
        isRecord(raw.details) && typeof raw.details.quantization_level === "string"
          ? raw.details.quantization_level.trim()
          : "";
      return [
        [
          raw.name,
          {
            ...(size === undefined ? {} : { sizeBytes: size }),
            ...(quantization === "" ? {} : { quantization }),
          },
        ] as const,
      ];
    }),
  );
}

const ENGINE_BY_OWNER: Readonly<Record<string, string>> = {
  vllm: "vLLM",
  llamacpp: "llama.cpp",
  organization_owner: "LM Studio",
  mlx: "MLX",
  "mlx-lm": "MLX",
};

/** llama.cpp's /props: the one loaded model, with or without a vision projector. */
function readLlamaCppVision(props: unknown): boolean | undefined {
  return isRecord(props) &&
    isRecord(props.modalities) &&
    typeof props.modalities.vision === "boolean"
    ? props.modalities.vision
    : undefined;
}

/** LM Studio's native model list types vision models "vlm" and text models "llm". */
function readLmStudioVision(list: unknown): ReadonlyMap<string, boolean> {
  if (!isRecord(list) || !Array.isArray(list.data)) return new Map();
  return new Map(
    list.data.flatMap((model) =>
      isRecord(model) &&
      typeof model.id === "string" &&
      (model.type === "vlm" || model.type === "llm")
        ? [[model.id, model.type === "vlm"] as const]
        : [],
    ),
  );
}

const METRICS = [
  { engine: "vLLM", running: "vllm:num_requests_running", waiting: "vllm:num_requests_waiting" },
  {
    engine: "llama.cpp",
    running: "llamacpp:requests_processing",
    waiting: "llamacpp:requests_deferred",
  },
] as const;

/** Sums each series across its labels; returns the first engine whose two gauges are present. */
function readMetrics(text: string): { engine: string; load: InferenceServerLoad } | undefined {
  const totals = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(\S+)/.exec(line.trim());
    if (match === null) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value) || value < 0) continue;
    totals.set(match[1]!, (totals.get(match[1]!) ?? 0) + value);
  }
  for (const family of METRICS) {
    const running = totals.get(family.running);
    const waiting = totals.get(family.waiting);
    if (running === undefined || waiting === undefined) continue;
    return {
      engine: family.engine,
      load: { running: Math.round(running), waiting: Math.round(waiting) },
    };
  }
  return undefined;
}

export const PROTOCOL_PATHS: ReadonlyArray<readonly [InferenceApiProtocol, string]> = [
  ["chat-completions", "chat/completions"],
  ["completions", "completions"],
  ["responses", "responses"],
  ["messages", "messages"],
];

export type ProbeErrorKind =
  | "timeout"
  | "connection_refused"
  | "dns_error"
  | "tls_error"
  | "network_error";

export const DNS_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_FAIL",
]);
const TLS_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
]);
const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "ABORT_ERR",
]);

/** Classifies a transport/fetch error into an actionable failure class without inspecting headers or secrets. */
export function classifyProbeError(error: unknown): {
  readonly kind: ProbeErrorKind;
  readonly code?: string;
} {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      const record = current as {
        readonly code?: unknown;
        readonly name?: unknown;
        readonly message?: unknown;
        readonly cause?: unknown;
        readonly reason?: unknown;
      };
      const code = typeof record.code === "string" ? record.code.trim() : undefined;
      if (code === "ECONNREFUSED") return { kind: "connection_refused", code };
      if (code !== undefined && DNS_ERROR_CODES.has(code)) return { kind: "dns_error", code };
      if (code !== undefined && TLS_ERROR_CODES.has(code)) return { kind: "tls_error", code };
      if (code !== undefined && TIMEOUT_ERROR_CODES.has(code)) return { kind: "timeout", code };
      if (record.name === "TimeoutError") return { kind: "timeout", ...(code ? { code } : {}) };
      if (typeof record.message === "string") {
        const msg = record.message;
        if (/\bECONNREFUSED\b/i.test(msg)) {
          return { kind: "connection_refused", code: code ?? "ECONNREFUSED" };
        }
        if (/\b(ENOTFOUND|EAI_AGAIN|getaddrinfo)\b/i.test(msg)) {
          return { kind: "dns_error", ...(code ? { code } : {}) };
        }
        if (/\b(certificate|self[- ]signed|unable to verify|tls|ssl)\b/i.test(msg)) {
          return { kind: "tls_error", ...(code ? { code } : {}) };
        }
        if (/\b(timed out|timeout)\b/i.test(msg)) {
          return { kind: "timeout", ...(code ? { code } : {}) };
        }
      }
      current = record.reason ?? record.cause;
      continue;
    }
    break;
  }
  return { kind: "network_error" };
}

export type Fetched =
  | {
      readonly _tag: "Response";
      readonly status: number;
      /** Undefined when the body was larger than the probe reads. */
      readonly body: string | undefined;
    }
  | {
      readonly _tag: "Unreachable";
      readonly timedOut: boolean;
      readonly errorKind: ProbeErrorKind;
      readonly errorCode?: string;
    };

/** The body as text, or undefined once it passes `maxBytes`; reading stops there. */
export const readCapped = (response: HttpClientResponse.HttpClientResponse, maxBytes: number) =>
  Effect.gen(function* () {
    const declared = Number(response.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    yield* response.stream.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size > maxBytes) return false;
        chunks.push(chunk);
        return true;
      }),
      Stream.runDrain,
    );
    return size > maxBytes ? undefined : Buffer.concat(chunks).toString("utf8");
  });

const ok = (fetched: Fetched): fetched is Extract<Fetched, { _tag: "Response" }> =>
  fetched._tag === "Response" && fetched.status >= 200 && fetched.status < 300;

export const jsonOf = (fetched: Fetched): unknown => {
  if (!ok(fetched) || fetched.body === undefined) return undefined;
  const decoded = decodeJson(fetched.body);
  return decoded._tag === "Some" ? decoded.value : undefined;
};

/**
 * One bounded request to a model server: the key goes as a bearer token only when one is given,
 * redirects are not followed, and the body is read up to `maxBytes`. Never fails; failures are
 * folded into the result, so the client error (which holds the request and its headers) is never
 * logged. Untraced, so the key never becomes a span attribute.
 */
export const probeRequest = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  apiKey: string,
  timeout: Duration.Input,
  maxBytes: number,
): Effect.Effect<Fetched> =>
  client.execute(apiKey === "" ? request : HttpClientRequest.bearerToken(request, apiKey)).pipe(
    Effect.flatMap((response) =>
      Effect.map(readCapped(response, maxBytes), (body): Fetched => ({
        _tag: "Response",
        status: response.status,
        body,
      })),
    ),
    // A redirect could carry the key to a host the user never registered.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.timeoutOption(timeout),
    Effect.map((result): Fetched =>
      result._tag === "Some"
        ? result.value
        : { _tag: "Unreachable", timedOut: true, errorKind: "timeout" },
    ),
    Effect.catch((error) => {
      const classified = classifyProbeError(error);
      return Effect.succeed<Fetched>({
        _tag: "Unreachable",
        timedOut: classified.kind === "timeout",
        errorKind: classified.kind,
        ...(classified.code !== undefined ? { errorCode: classified.code } : {}),
      });
    }),
  );

export type EndpointHealthResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly errorKind?: ProbeErrorKind;
      readonly errorCode?: string;
      readonly status?: number;
      readonly reason: string;
    };

/**
 * Bounded 10-second pre-flight endpoint health check (`GET {base}/models`, no redirects) so dead
 * or blackholed local ports fail fast with the exact cause instead of hanging for 5+ minutes.
 */
export const checkEndpointHealth = (
  client: HttpClient.HttpClient,
  base: string,
  apiKey: string,
  timeout: Duration.Input = PREFLIGHT_HEALTH_TIMEOUT,
): Effect.Effect<EndpointHealthResult> =>
  probeRequest(
    client,
    HttpClientRequest.get(`${base}/models`),
    apiKey,
    timeout,
    LIST_MAX_BYTES,
  ).pipe(
    Effect.map((fetched): EndpointHealthResult => {
      if (fetched._tag === "Unreachable") {
        const timeoutSeconds = Math.max(
          1,
          Math.round(Duration.toMillis(Duration.fromInputUnsafe(timeout)) / 1_000),
        );
        const reason =
          fetched.errorKind === "timeout"
            ? `Pre-flight health check timed out after ${timeoutSeconds}s: the model server at ${base} did not respond.`
            : fetched.errorKind === "connection_refused"
              ? `Pre-flight health check failed (connection refused): nothing is listening at ${base}.`
              : fetched.errorKind === "dns_error"
                ? `Pre-flight health check failed (DNS lookup failed): could not resolve host for ${base}.`
                : fetched.errorKind === "tls_error"
                  ? `Pre-flight health check failed (TLS certificate error): secure connection to ${base} was rejected.`
                  : `Pre-flight health check failed: could not connect to the model server at ${base}.`;
        return {
          ok: false,
          timedOut: fetched.timedOut,
          errorKind: fetched.errorKind,
          ...(fetched.errorCode !== undefined ? { errorCode: fetched.errorCode } : {}),
          reason,
        };
      }
      if (
        (fetched.status >= 200 && fetched.status < 300) ||
        fetched.status === 404 ||
        fetched.status === 405
      ) {
        return { ok: true };
      }
      if (fetched.status === 401 || fetched.status === 403) {
        return {
          ok: false,
          timedOut: false,
          status: fetched.status,
          reason: `Pre-flight health check failed: the model server rejected credentials (HTTP ${fetched.status}).`,
        };
      }
      if (fetched.status >= 300 && fetched.status < 400) {
        return {
          ok: false,
          timedOut: false,
          status: fetched.status,
          reason: `Pre-flight health check failed: the model server redirected (HTTP ${fetched.status}); redirects are not followed.`,
        };
      }
      return {
        ok: false,
        timedOut: false,
        status: fetched.status,
        reason: `Pre-flight health check failed: the model server returned HTTP ${fetched.status} for GET /models.`,
      };
    }),
  );

/**
 * Unloads a loaded model from Ollama via `POST /api/generate` with `{ model, keep_alive: 0 }`
 * (falling back to `POST /api/chat` on HTTP 400 for models that reject `/api/generate`) so
 * Unified RAM / VRAM is freed immediately.
 */
export const unloadOllamaModel = (
  client: HttpClient.HttpClient,
  origin: string,
  apiKey: string,
  serverId: InferenceServerId,
  modelId: string,
  timeout: Duration.Input = PREFLIGHT_HEALTH_TIMEOUT,
): Effect.Effect<UnloadLocalModelResult> =>
  Effect.gen(function* () {
    const fetched = yield* probeRequest(
      client,
      HttpClientRequest.post(`${origin}/api/generate`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ model: modelId, keep_alive: 0 }),
      ),
      apiKey,
      timeout,
      ENRICHMENT_MAX_BYTES,
    );
    if (fetched._tag === "Unreachable") {
      return {
        unloaded: false,
        serverId,
        modelId,
        message: fetched.timedOut
          ? `Timed out unloading ${modelId} from ${serverId}.`
          : `Could not reach ${serverId} to unload ${modelId}.`,
      } satisfies UnloadLocalModelResult;
    }
    if (fetched.status >= 200 && fetched.status < 300) {
      return {
        unloaded: true,
        serverId,
        modelId,
        message: `Unloaded ${modelId} from memory.`,
      } satisfies UnloadLocalModelResult;
    }
    if (fetched.status === 400) {
      const chatFallback = yield* probeRequest(
        client,
        HttpClientRequest.post(`${origin}/api/chat`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ model: modelId, messages: [], keep_alive: 0 }),
        ),
        apiKey,
        timeout,
        ENRICHMENT_MAX_BYTES,
      );
      if (
        chatFallback._tag === "Response" &&
        chatFallback.status >= 200 &&
        chatFallback.status < 300
      ) {
        return {
          unloaded: true,
          serverId,
          modelId,
          message: `Unloaded ${modelId} from memory.`,
        } satisfies UnloadLocalModelResult;
      }
    }
    if (fetched.status === 404 || fetched.status === 405) {
      return {
        unloaded: false,
        serverId,
        modelId,
        message: `Server ${serverId} does not support Ollama /api/generate unload (HTTP ${fetched.status}).`,
      } satisfies UnloadLocalModelResult;
    }
    return {
      unloaded: false,
      serverId,
      modelId,
      message: `Server ${serverId} returned HTTP ${fetched.status} when unloading ${modelId}.`,
    } satisfies UnloadLocalModelResult;
  });

/**
 * Unloads a loaded model from LM Studio (`llmster`) via `POST /api/v1/models/unload`, falling back
 * gracefully to `{ model }` payload or `DELETE /api/v0/models/:id` for older LM Studio builds.
 */
export const unloadLmStudioModel = (
  client: HttpClient.HttpClient,
  origin: string,
  apiKey: string,
  serverId: InferenceServerId,
  modelId: string,
  timeout: Duration.Input = PREFLIGHT_HEALTH_TIMEOUT,
): Effect.Effect<UnloadLocalModelResult> =>
  Effect.gen(function* () {
    const primary = yield* probeRequest(
      client,
      HttpClientRequest.post(`${origin}/api/v1/models/unload`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ instance_id: modelId }),
      ),
      apiKey,
      timeout,
      ENRICHMENT_MAX_BYTES,
    );
    if (primary._tag === "Unreachable") {
      return {
        unloaded: false,
        serverId,
        modelId,
        message: primary.timedOut
          ? `Timed out unloading ${modelId} from LM Studio (${serverId}).`
          : `Could not reach LM Studio (${serverId}) to unload ${modelId}.`,
      } satisfies UnloadLocalModelResult;
    }
    if (primary.status >= 200 && primary.status < 300) {
      return {
        unloaded: true,
        serverId,
        modelId,
        message: `Unloaded ${modelId} from LM Studio memory.`,
      } satisfies UnloadLocalModelResult;
    }
    if (primary.status === 400 || primary.status === 422) {
      const altBody = yield* probeRequest(
        client,
        HttpClientRequest.post(`${origin}/api/v1/models/unload`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ model: modelId }),
        ),
        apiKey,
        timeout,
        ENRICHMENT_MAX_BYTES,
      );
      if (altBody._tag === "Response" && altBody.status >= 200 && altBody.status < 300) {
        return {
          unloaded: true,
          serverId,
          modelId,
          message: `Unloaded ${modelId} from LM Studio memory.`,
        } satisfies UnloadLocalModelResult;
      }
    }
    if (primary.status === 404 || primary.status === 405) {
      const del = yield* probeRequest(
        client,
        HttpClientRequest.delete(`${origin}/api/v0/models/${encodeURIComponent(modelId)}`),
        apiKey,
        timeout,
        ENRICHMENT_MAX_BYTES,
      );
      if (del._tag === "Response" && del.status >= 200 && del.status < 300) {
        return {
          unloaded: true,
          serverId,
          modelId,
          message: `Unloaded ${modelId} from LM Studio memory.`,
        } satisfies UnloadLocalModelResult;
      }
      return {
        unloaded: false,
        serverId,
        modelId,
        message: `LM Studio server ${serverId} does not support model unload (HTTP ${primary.status}).`,
      } satisfies UnloadLocalModelResult;
    }
    return {
      unloaded: false,
      serverId,
      modelId,
      message: `LM Studio server ${serverId} returned HTTP ${primary.status} when unloading ${modelId}.`,
    } satisfies UnloadLocalModelResult;
  });

const UNSUPPORTED_ROUTE_BODY =
  /\b(not implemented|not supported|unsupported|unknown (route|endpoint|path)|404 page not found)\b/i;

const RESPONSES_REQUIRED_FIELD_BODY =
  /\b(model|input)\b.{0,24}\b(required|missing)\b|\bmissing\b.{0,24}\b(model|input)\b/i;

function isStructuredResponsesValidation400(body: string | undefined): boolean {
  if (body === undefined || UNSUPPORTED_ROUTE_BODY.test(body)) return false;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.error)) return false;
    const err = parsed.error;
    const typeOrCode =
      (typeof err.type === "string" ? err.type : "") ||
      (typeof err.code === "string" ? err.code : "");
    const message = typeof err.message === "string" ? err.message : "";
    return (
      typeOrCode === "invalid_request_error" &&
      RESPONSES_REQUIRED_FIELD_BODY.test(message) &&
      !UNSUPPORTED_ROUTE_BODY.test(message)
    );
  } catch {
    return false;
  }
}

/**
 * Decides whether a probe POST `{}` confirms a protocol is served.
 *
 * IMPORTANT: Generic HTTP 400 on `/v1/responses` MUST NOT mark an endpoint as supporting Codex
 * `/v1/responses` — incompatible proxies return generic HTTP 400 to unknown payloads. However,
 * OpenAI Responses API servers (including Ollama 0.40+) answer `{}` with HTTP 400 plus a
 * structured `{ error: { type: "invalid_request_error", message: "model is required" } }` body,
 * which unambiguously proves the `/v1/responses` handler is implemented.
 */
export function isProtocolProbeSupported(
  protocol: InferenceApiProtocol,
  fetched: Fetched,
): boolean {
  if (fetched._tag !== "Response") return false;
  if (fetched.status >= 200 && fetched.status < 300) return true;
  if (protocol === "responses") {
    if (fetched.status === 400) {
      return isStructuredResponsesValidation400(fetched.body);
    }
    if (fetched.status === 422) {
      return fetched.body === undefined || !UNSUPPORTED_ROUTE_BODY.test(fetched.body);
    }
    return false;
  }
  return fetched.status === 400 || fetched.status === 422;
}

/**
 * The protocols among `protocols` that `base` routes. An empty POST costs no generation: a served
 * route rejects it as invalid (400/422, except `/v1/responses` which requires 2xx or a valid 422
 * so incompatible Ollama 400s never falsely claim Responses API support), while a missing route
 * answers 404/405.
 */
export const servedProtocols = (
  client: HttpClient.HttpClient,
  base: string,
  apiKey: string,
  options: {
    readonly protocols?: ReadonlyArray<readonly [InferenceApiProtocol, string]>;
    readonly timeout?: Duration.Input;
  } = {},
) =>
  Effect.forEach(
    options.protocols ?? PROTOCOL_PATHS,
    ([protocol, path]) =>
      probeRequest(
        client,
        HttpClientRequest.post(`${base}/${path}`).pipe(
          HttpClientRequest.bodyText("{}", "application/json"),
        ),
        apiKey,
        options.timeout ?? ENRICHMENT_TIMEOUT,
        ENRICHMENT_MAX_BYTES,
      ).pipe(
        Effect.map((fetched) => (isProtocolProbeSupported(protocol, fetched) ? [protocol] : [])),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((found) => found.flat()));

/** An OpenAI-format `/models` body: its models, and the engine its `owned_by` names, if known. */
export function readModelList(
  body: string,
): { readonly models: ReadonlyArray<InferenceServerModel>; readonly engine?: string } | undefined {
  const list = decodeModelList(body);
  if (list._tag === "None") return undefined;
  const rawOwner = list.value.data.find(isRecord)?.owned_by;
  const owner = typeof rawOwner === "string" ? rawOwner.trim().toLowerCase() : undefined;
  const engine =
    owner !== undefined && Object.hasOwn(ENGINE_BY_OWNER, owner)
      ? ENGINE_BY_OWNER[owner]
      : undefined;
  const models = list.value.data.flatMap((raw) => {
    const model = readModel(raw);
    return model === undefined ? [] : [model];
  });
  return engine === undefined ? { models } : { models, engine };
}

// `Equal.equals` compares arrays and plain objects structurally.
const withoutProbeNoise = (snapshots: ReadonlyArray<InferenceServerSnapshot>) =>
  snapshots.map(({ checkedAt: _checkedAt, load: _load, ...rest }) => rest);

/** One Ollama model's `/api/show` facts, reused while its digest is unchanged. */
interface OllamaShown {
  readonly digest: string;
  readonly facts: ReturnType<typeof readOllamaShow>;
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const imageVerdicts = yield* InferenceImageVerdicts.InferenceImageVerdicts;
  const stateRef = yield* Ref.make<ReadonlyArray<InferenceServerSnapshot>>([]);
  const ollamaShown = yield* Ref.make(new Map<string, ReadonlyMap<string, OllamaShown>>());
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<InferenceServerSnapshot>>(),
    PubSub.shutdown,
  );

  const send = (
    request: HttpClientRequest.HttpClientRequest,
    apiKey: string,
    timeout: Duration.Input,
    maxBytes: number,
  ) => probeRequest(client, request, apiKey, timeout, maxBytes);

  const get = (
    url: string,
    apiKey: string,
    { timeout = ENRICHMENT_TIMEOUT, maxBytes = ENRICHMENT_MAX_BYTES } = {},
  ) => send(HttpClientRequest.get(url), apiKey, timeout, maxBytes);

  /** Context windows for the models Ollama lists, asking `/api/show` only about new digests. */
  const ollamaWindows = Effect.fnUntraced(function* (
    id: InferenceServerId,
    origin: string,
    apiKey: string,
    tags: typeof OllamaTags.Type,
  ) {
    const known = (yield* Ref.get(ollamaShown)).get(id) ?? new Map<string, OllamaShown>();
    const listed = tags.models
      .slice(0, MAX_MODELS)
      .flatMap((raw) =>
        isRecord(raw) && typeof raw.name === "string"
          ? [{ name: raw.name, digest: typeof raw.digest === "string" ? raw.digest : "" }]
          : [],
      );
    const isKnown = ({ name, digest }: { name: string; digest: string }) =>
      digest !== "" && known.get(name)?.digest === digest;
    // A few new models per probe; the rest are asked about on later probes.
    const asking = new Set(
      listed
        .filter((model) => !isKnown(model))
        .slice(0, MAX_OLLAMA_SHOWS_PER_PROBE)
        .map(({ name }) => name),
    );
    const shown = yield* Effect.forEach(
      listed.filter((model) => isKnown(model) || asking.has(model.name)),
      ({ name, digest }) =>
        isKnown({ name, digest })
          ? Effect.succeed([name, known.get(name)!] as const)
          : send(
              HttpClientRequest.post(`${origin}/api/show`).pipe(
                HttpClientRequest.bodyJsonUnsafe({ model: name }),
              ),
              apiKey,
              ENRICHMENT_TIMEOUT,
              ENRICHMENT_MAX_BYTES,
            ).pipe(
              Effect.map(
                (fetched) => [name, { digest, facts: readOllamaShow(jsonOf(fetched)) }] as const,
              ),
            ),
      { concurrency: 4 },
    );
    const next = new Map(shown);
    // Only models the server still lists are kept, so the cache stays bounded.
    yield* Ref.update(ollamaShown, (all) => new Map(all).set(id, next));
    return next;
  });

  const probe = Effect.fnUntraced(function* (id: InferenceServerId, config: InferenceServerConfig) {
    const endpoint = parseBaseUrl(config.baseUrl);
    const base = {
      id,
      displayName: displayNameOf(id, config),
      baseUrl: endpoint.display,
      enabled: config.enabled,
      models: [],
      ...(isOnThisComputer(config.baseUrl) ? { onThisComputer: true } : {}),
    } as const;
    if (!config.enabled) {
      return { ...base, status: "unreachable", checkedAt: null, message: "Turned off." } as const;
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if ("error" in endpoint) {
      return { ...base, status: "error", checkedAt, message: endpoint.error } as const;
    }
    const key = config.apiKey.trim();
    const failed = (message: string) => ({ ...base, status: "error", checkedAt, message }) as const;

    const listed = yield* get(`${endpoint.base}/models`, key, {
      timeout: MODELS_TIMEOUT,
      maxBytes: LIST_MAX_BYTES,
    });
    if (listed._tag === "Unreachable") {
      const unreachableMessage =
        listed.errorKind === "timeout"
          ? "The server did not answer in time."
          : listed.errorKind === "dns_error"
            ? "Could not resolve the server hostname (DNS lookup failed)."
            : listed.errorKind === "tls_error"
              ? "TLS certificate verification failed for the server."
              : "Could not connect to the server.";
      return {
        ...base,
        status: "unreachable",
        checkedAt,
        message: unreachableMessage,
      } as const;
    }
    if (listed.status === 401 || listed.status === 403) {
      return failed("The server rejected the API key.");
    }
    if (listed.status >= 300 && listed.status < 400) {
      return failed("The server redirected elsewhere; register the address it redirects to.");
    }
    if (listed.status === 404 && endpoint.atRoot) {
      // Ollama's own root answers /api/tags but not /models; its OpenAI address ends in /v1.
      const tags = jsonOf(yield* get(`${endpoint.origin}/api/tags`, key));
      if (isOllamaTags(tags)) {
        return failed(
          "This is Ollama's own address. Use its OpenAI-compatible address ending in /v1.",
        );
      }
    }
    if (listed.status < 200 || listed.status >= 300) {
      return failed(`The server answered ${listed.status} when listing models.`);
    }
    if (listed.body === undefined) {
      return failed("The server's model list is too large to read.");
    }
    const list = readModelList(listed.body);
    if (list === undefined) {
      return failed("The server's model list is not in the OpenAI format.");
    }
    const ownerEngine = list.engine;

    // Optional: a failure here never downgrades the model list above. Engine endpoints live at
    // the origin, so a base under another path (a proxy, a gateway) gets no requests there.
    const atRoot = endpoint.atRoot;
    const [tags, metricsText, slots, protocols, llamaCppProps, lmStudioModels] = yield* Effect.all(
      [
        atRoot && ownerEngine === undefined
          ? get(`${endpoint.origin}/api/tags`, key, { maxBytes: LIST_MAX_BYTES }).pipe(
              Effect.map(jsonOf),
            )
          : Effect.undefined,
        atRoot ? get(`${endpoint.origin}/metrics`, key) : Effect.undefined,
        atRoot && ownerEngine === "llama.cpp"
          ? get(`${endpoint.origin}/slots`, key).pipe(Effect.map(jsonOf))
          : Effect.undefined,
        servedProtocols(client, endpoint.base, key),
        atRoot && ownerEngine === "llama.cpp"
          ? get(`${endpoint.origin}/props`, key).pipe(Effect.map(jsonOf))
          : Effect.undefined,
        atRoot && ownerEngine === "LM Studio"
          ? get(`${endpoint.origin}/api/v0/models`, key, { maxBytes: LIST_MAX_BYTES }).pipe(
              Effect.map(jsonOf),
            )
          : Effect.undefined,
      ],
      { concurrency: "unbounded" },
    );
    const ollama = isOllamaTags(tags)
      ? yield* ollamaWindows(id, endpoint.origin, key, tags)
      : undefined;
    const ollamaSizes = isOllamaTags(tags) ? readOllamaTagSizes(tags) : undefined;
    const listedModels = list.models;
    const lmStudioVision = readLmStudioVision(lmStudioModels);
    // /props describes the one model llama.cpp serves; with several listed it may not be theirs.
    const llamaCppVision =
      listedModels.length === 1 ? readLlamaCppVision(llamaCppProps) : undefined;
    // Engines that report vision are believed until a check of our own says otherwise.
    const checkedImages = yield* imageVerdicts.forAddress(endpoint.display);
    const models = listedModels
      .map((model): InferenceServerModel => {
        const { vision: ollamaVision, ...facts } = ollama?.get(model.id)?.facts ?? {};
        const reported = ollamaVision ?? lmStudioVision.get(model.id) ?? llamaCppVision;
        const image =
          checkedImages(model.id) ??
          (reported === undefined
            ? undefined
            : { supported: reported, source: "reported" as const });
        return {
          ...facts,
          ...ollamaSizes?.get(model.id),
          ...model,
          ...(image === undefined ? {} : { capabilities: { image } }),
        };
      })
      .slice(0, MAX_MODELS);
    const metrics =
      metricsText !== undefined && ok(metricsText) && metricsText.body !== undefined
        ? readMetrics(metricsText.body)
        : undefined;
    const engine = ollama !== undefined ? "Ollama" : (ownerEngine ?? metrics?.engine);
    // A slot count means concurrent requests only where that is verified for the engine.
    const maxConcurrentRequests =
      engine === "llama.cpp" && Array.isArray(slots) && slots.length > 0 ? slots.length : undefined;
    return {
      ...base,
      status: "ready",
      checkedAt,
      models,
      ...(engine === undefined ? {} : { engine }),
      ...(metrics === undefined ? {} : { load: metrics.load }),
      ...(maxConcurrentRequests === undefined ? {} : { maxConcurrentRequests }),
      ...(protocols.length === 0 ? {} : { apiProtocols: protocols }),
    } as const;
  });

  const gatewayQueues = yield* Ref.make(new Map<InferenceServerId, InferenceGatewayQueue>());
  const withGatewayQueues = (
    snapshots: ReadonlyArray<InferenceServerSnapshot>,
    queues: ReadonlyMap<InferenceServerId, InferenceGatewayQueue>,
  ) =>
    snapshots.map((snapshot) => {
      const queue = queues.get(snapshot.id);
      const { gatewayQueue: _previous, ...rest } = snapshot;
      return queue === undefined ? rest : { ...rest, gatewayQueue: queue };
    });

  // `current` always has the latest probe, but clients hear only about changes that matter:
  // every probe moves `checkedAt` and usually `load`, and a broadcast per interval would resend
  // the whole provider payload to every client. Requests waiting in the gateway's queue matter,
  // so they broadcast; running ones never reach the snapshot.
  // Probes and every admission change publish concurrently. One at a time, each from the state as
  // it stands when its turn comes, so neither overwrites a newer probe or queue with an older one
  // and clients hear changes in the order `current` took them.
  const publishing = yield* Semaphore.make(1);
  const publishFrom = (
    snapshotsOf: (
      current: ReadonlyArray<InferenceServerSnapshot>,
    ) => ReadonlyArray<InferenceServerSnapshot>,
  ) =>
    publishing.withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(stateRef);
        const next = withGatewayQueues(snapshotsOf(previous), yield* Ref.get(gatewayQueues));
        yield* Ref.set(stateRef, next);
        if (!Equal.equals(withoutProbeNoise(previous), withoutProbeNoise(next))) {
          yield* PubSub.publish(changes, next);
        }
      }),
    );
  const publish = (snapshots: ReadonlyArray<InferenceServerSnapshot>) =>
    publishFrom(() => snapshots);

  // Untraced: it runs on every admission change; the gateway's request span covers it.
  const publishGatewayQueue = Effect.fnUntraced(function* (
    id: InferenceServerId,
    queue: InferenceGatewayQueue,
  ) {
    // Only waiting requests reach clients, so a request that is admitted at once broadcasts
    // nothing; copying the two fields keeps anything else the caller holds off the wire.
    yield* Ref.update(gatewayQueues, (queues) => {
      const next = new Map(queues);
      if (queue.waiting.length === 0) next.delete(id);
      else next.set(id, { capacity: queue.capacity, waiting: queue.waiting });
      return next;
    });
    yield* publishFrom((current) => current);
  });

  // One refresh at a time: a slow probe of old settings must not publish after
  // the change's own refresh and resurrect a removed server.
  const refreshLock = yield* Semaphore.make(1);
  const refresh = (only?: InferenceServerId) =>
    Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      if (settings === null) return yield* Ref.get(stateRef);
      const previous = new Map(
        (yield* Ref.get(stateRef)).map((snapshot) => [snapshot.id, snapshot]),
      );
      const entries = Object.entries(settings.inferenceServers).map(
        ([rawId, config]) => [InferenceServerId.make(rawId), config] as const,
      );
      const live = new Set<string>(entries.map(([id]) => id));
      yield* Ref.update(ollamaShown, (all) => new Map([...all].filter(([id]) => live.has(id))));
      // New servers show as checking until their first probe lands.
      yield* publish(
        entries.map(
          ([id, config]) =>
            previous.get(id) ?? {
              id,
              displayName: displayNameOf(id, config),
              baseUrl: parseBaseUrl(config.baseUrl).display,
              enabled: config.enabled,
              status: "checking" as const,
              checkedAt: null,
              models: [],
            },
        ),
      );
      const snapshots = yield* Effect.forEach(
        entries,
        ([id, config]) => {
          const known = previous.get(id);
          return only === undefined || only === id || known === undefined
            ? probe(id, config)
            : Effect.succeed(known);
        },
        { concurrency: 4 },
      );
      yield* publish(snapshots);
      return snapshots;
    }).pipe(
      refreshLock.withPermits(1),
      Effect.catchCause((cause) =>
        Effect.logError("inference server refresh failed", { cause }).pipe(
          Effect.andThen(Ref.get(stateRef)),
        ),
      ),
    );

  // Settings edits re-probe straight away so a new server shows up without
  // waiting for the interval, and a removed one leaves the list.
  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.inferenceServers),
    Stream.changes,
    Stream.runForEach(() => refresh()),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) =>
        Effect.sleep(Duration.toMillis(Duration.fromInputUnsafe(wait)) <= 0 ? "60 seconds" : wait),
      ),
      Effect.andThen(backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh() : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  // Startup never waits on a server that may be asleep or gone.
  yield* refresh().pipe(Effect.forkScoped);

  const MAX_UNLISTED_WARNED = 512;
  const unlistedWarned = new Set<string>();
  const servedContextWindow = (selection: Pick<ModelSelection, "instanceId" | "model">) =>
    Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      if (settings._tag === "None") return undefined;
      const serverId = settings.value.providerInstances[selection.instanceId]?.inferenceServerId;
      if (serverId === undefined || settings.value.inferenceServers[serverId]?.enabled !== true) {
        return undefined;
      }
      const snapshot = (yield* Ref.get(stateRef)).find((candidate) => candidate.id === serverId);
      if (snapshot?.status !== "ready") return undefined;
      const model = snapshot.models.find(
        (candidate) =>
          selection.model === candidate.id || selection.model.endsWith(`/${candidate.id}`),
      );
      // Once per server and model (bounded to MAX_UNLISTED_WARNED): this runs on every turn.
      const warnKey = `${serverId}\u0000${selection.model}`;
      if (model === undefined && !unlistedWarned.has(warnKey)) {
        if (unlistedWarned.size >= MAX_UNLISTED_WARNED) {
          const oldest = unlistedWarned.values().next().value;
          if (oldest !== undefined) unlistedWarned.delete(oldest);
        }
        unlistedWarned.add(warnKey);
        yield* Effect.logWarning("linked inference server does not list the selected model", {
          instanceId: selection.instanceId,
          inferenceServerId: serverId,
        });
      }
      return model?.servedContextWindow;
    });

  const unloadModel = (serverId: InferenceServerId, modelId: string) =>
    Effect.gen(function* () {
      const normalizedModelId = modelId.trim();
      if (normalizedModelId === "") {
        return {
          unloaded: false,
          serverId,
          modelId,
          message: "Model ID must not be empty.",
        } satisfies UnloadLocalModelResult;
      }
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      const config = settings?.inferenceServers[serverId];
      if (config === undefined) {
        return {
          unloaded: false,
          serverId,
          modelId: normalizedModelId,
          message: `Inference server "${serverId}" is not registered.`,
        } satisfies UnloadLocalModelResult;
      }
      if (!config.enabled) {
        return {
          unloaded: false,
          serverId,
          modelId: normalizedModelId,
          message: `Inference server "${serverId}" is disabled.`,
        } satisfies UnloadLocalModelResult;
      }
      const endpoint = parseBaseUrl(config.baseUrl);
      if ("error" in endpoint) {
        return {
          unloaded: false,
          serverId,
          modelId: normalizedModelId,
          message: endpoint.error,
        } satisfies UnloadLocalModelResult;
      }
      const snapshot = (yield* Ref.get(stateRef)).find((candidate) => candidate.id === serverId);
      if (snapshot?.engine === "LM Studio") {
        return yield* unloadLmStudioModel(
          client,
          endpoint.origin,
          config.apiKey.trim(),
          serverId,
          normalizedModelId,
        );
      }
      if (
        snapshot?.engine === "llama.cpp" ||
        snapshot?.engine === "vLLM" ||
        snapshot?.engine === "MLX"
      ) {
        return {
          unloaded: false,
          serverId,
          modelId: normalizedModelId,
          message: `${snapshot.engine} (${serverId}) does not expose a dynamic model unload endpoint.`,
        } satisfies UnloadLocalModelResult;
      }
      const ollamaResult = yield* unloadOllamaModel(
        client,
        endpoint.origin,
        config.apiKey.trim(),
        serverId,
        normalizedModelId,
      );
      if (
        !ollamaResult.unloaded &&
        snapshot?.engine === undefined &&
        ollamaResult.message.includes("does not support Ollama /api/generate unload")
      ) {
        return yield* unloadLmStudioModel(
          client,
          endpoint.origin,
          config.apiKey.trim(),
          serverId,
          normalizedModelId,
        );
      }
      return ollamaResult;
    });

  return {
    current: Ref.get(stateRef),
    refresh,
    servedContextWindow,
    publishGatewayQueue,
    unloadModel,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies InferenceServerRegistry["Service"];
});

export const layer = Layer.effect(InferenceServerRegistry, make);
