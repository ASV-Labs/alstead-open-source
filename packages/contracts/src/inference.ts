import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const INFERENCE_SERVER_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/** A user-registered model server (Ollama, LM Studio, llama.cpp, vLLM, ...) this environment can reach. */
export const InferenceServerId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(INFERENCE_SERVER_ID_PATTERN),
).pipe(Schema.brand("InferenceServerId"));
export type InferenceServerId = typeof InferenceServerId.Type;

/**
 * Why a base URL cannot be used for an inference server, or undefined when it
 * can. Saving refuses these, and a probe of an older saved entry reports them
 * without sending a request.
 */
export function inferenceServerBaseUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "Enter a full address, such as http://localhost:11434/v1.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "The address must start with http:// or https://.";
  }
  if (url.username !== "" || url.password !== "") {
    return "Put credentials in the API key, not the address.";
  }
  if (url.search !== "" || url.hash !== "") {
    return "The address cannot carry a query string; put credentials in the API key.";
  }
  return undefined;
}

const privateIPv4 = (octets: ReadonlyArray<number>): boolean => {
  const [a = -1, b = -1] = octets;
  return (
    a === 127 || // loopback
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local
    (a === 100 && b >= 64 && b <= 127) // CGNAT, which Tailscale uses
  );
};

/**
 * Whether an address points at a network the user controls: loopback,
 * private (RFC 1918, IPv6 ULA), link-local, CGNAT/Tailscale (100.64.0.0/10),
 * `.local`, or a `.ts.net` tailnet name. Any other host may be a cloud
 * gateway that merely speaks the OpenAI protocol.
 */
export function isPrivateNetworkAddress(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net")
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) return privateIPv4(v4.slice(1).map(Number));
  if (!host.includes(":")) return false;
  if (host === "::1") return true;
  // The URL parser writes IPv4-mapped addresses in hex: ::ffff:7f00:1 is 127.0.0.1.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped !== null) {
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return privateIPv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  const first = parseInt(host.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80; // ULA, link-local
}

export const InferenceServerStatus = Schema.Literals(["checking", "ready", "unreachable", "error"]);
export type InferenceServerStatus = typeof InferenceServerStatus.Type;

const isInferenceServerStatus = Schema.is(InferenceServerStatus);

/**
 * A status a newer server reports that this build does not know reads as
 * "checking" (not ready, not failed); the snapshot's message still says what
 * the server reported.
 */
const ForwardCompatibleInferenceServerStatus = Schema.String.pipe(
  Schema.decodeTo(
    InferenceServerStatus,
    SchemaTransformation.transform({
      decode: (raw: string): InferenceServerStatus =>
        isInferenceServerStatus(raw) ? raw : "checking",
      encode: (status: InferenceServerStatus): string => status,
    }),
  ),
);

const InferenceModelImageSource = Schema.Literals(["reported", "checked"]);
type InferenceModelImageSource = typeof InferenceModelImageSource.Type;
const isInferenceModelImageSource = Schema.is(InferenceModelImageSource);

/**
 * A source a newer server names that this build does not know reads as "reported": its verdict
 * still decides, and the snapshot carrying it is not dropped.
 */
const ForwardCompatibleInferenceModelImageSource = Schema.String.pipe(
  Schema.decodeTo(
    InferenceModelImageSource,
    SchemaTransformation.transform({
      decode: (raw: string): InferenceModelImageSource =>
        isInferenceModelImageSource(raw) ? raw : "reported",
      encode: (source: InferenceModelImageSource): string => source,
    }),
  ),
);

/** Whether a model reads images: as its engine reports, or as a check by sending test images found. */
export const InferenceModelImageSupport = Schema.Struct({
  supported: Schema.Boolean,
  source: ForwardCompatibleInferenceModelImageSource,
  /** When the check ran; clients offer to check again after a day, as a server can swap weights. */
  checkedAt: Schema.optional(Schema.String),
});
export type InferenceModelImageSupport = typeof InferenceModelImageSupport.Type;

/** Absent fields mean unknown, and unknown means images are sent. */
export const InferenceModelCapabilities = Schema.Struct({
  image: Schema.optional(InferenceModelImageSupport),
});
export type InferenceModelCapabilities = typeof InferenceModelCapabilities.Type;

export const InferenceServerModel = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The limit the server enforces for requests; only this drives budgets. */
  servedContextWindow: Schema.optional(NonNegativeInt),
  /** What the weights were trained for; informational only. */
  trainedContextWindow: Schema.optional(NonNegativeInt),
  maxOutputTokens: Schema.optional(NonNegativeInt),
  reasoningEfforts: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  capabilities: Schema.optional(InferenceModelCapabilities),
  /** Bytes of weights the server reports for the model (Ollama's `/api/tags` size); absent when unknown. */
  sizeBytes: Schema.optional(NonNegativeInt),
  /** The weights' quantization as the server names it, such as Q4_K_M. */
  quantization: Schema.optional(TrimmedNonEmptyString),
  /**
   * KV cache bytes one token of context takes in the layers that attend over the whole context,
   * from the model's attention layout; see `modelFit`.
   */
  kvCacheBytesPerToken: Schema.optional(NonNegativeInt),
  /** KV cache bytes the model's sliding-window layers keep at their full window; absent without any. */
  kvCacheWindowBytes: Schema.optional(NonNegativeInt),
});
export type InferenceServerModel = typeof InferenceServerModel.Type;

export const InferenceServerLoad = Schema.Struct({
  running: NonNegativeInt,
  waiting: NonNegativeInt,
});
export type InferenceServerLoad = typeof InferenceServerLoad.Type;

/** Request protocols a server serves under its base URL, as the inference gateway forwards them. */
export const InferenceApiProtocol = Schema.Literals([
  "chat-completions",
  "completions",
  "responses",
  "messages",
]);
export type InferenceApiProtocol = typeof InferenceApiProtocol.Type;

/** Who asked: a user's turn, a scheduled task, a persistent session, or Workshop's own background writing. */
export const InferenceRequestPurpose = Schema.Literals([
  "interactive",
  "scheduled",
  "persistent",
  "background",
]);
export type InferenceRequestPurpose = typeof InferenceRequestPurpose.Type;

/**
 * Requests waiting for one of the gateway's slots on this server; other clients are not counted.
 * Running requests are left out on purpose: they start and end at every agent step, and each
 * change would resend the whole provider payload to every client.
 */
export const InferenceGatewayQueue = Schema.Struct({
  capacity: NonNegativeInt,
  waiting: Schema.Array(
    Schema.Struct({
      threadId: Schema.optional(ThreadId),
      purpose: InferenceRequestPurpose,
      position: NonNegativeInt,
    }),
  ),
});
export type InferenceGatewayQueue = typeof InferenceGatewayQueue.Type;

/** The server's retained prompt states; omitted when it does not report a budget. */
export const InferenceServerPromptCache = Schema.Struct({
  budgetBytes: NonNegativeInt,
  retainedBytes: Schema.optional(NonNegativeInt),
  states: Schema.optional(NonNegativeInt),
  /** Prompt tokens restored from cache over the latest probe interval that saw requests. */
  recentCachedShare: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
  /** `saturated-falling`: full, and the cached share dropped since the interval before. */
  status: Schema.Literals(["none", "ok", "saturated-falling"]),
});
export type InferenceServerPromptCache = typeof InferenceServerPromptCache.Type;

/** What the last probe of a registered server found. Never carries its API key. */
export const InferenceServerSnapshot = Schema.Struct({
  id: InferenceServerId,
  displayName: TrimmedNonEmptyString,
  baseUrl: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  status: ForwardCompatibleInferenceServerStatus,
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.optional(TrimmedNonEmptyString),
  engine: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(InferenceServerModel),
  load: Schema.optional(InferenceServerLoad),
  /** Requests the server says it runs at once; reported only for engines where that meaning is verified. */
  maxConcurrentRequests: Schema.optional(NonNegativeInt),
  /** Prompt cache health; no probe reports it yet. */
  promptCache: Schema.optional(InferenceServerPromptCache),
  /** Protocols the probe saw the server route; absent when none were confirmed. */
  apiProtocols: Schema.optional(Schema.Array(InferenceApiProtocol)),
  /** Requests the gateway holds for a slot on this server; absent while none wait. */
  gatewayQueue: Schema.optional(InferenceGatewayQueue),
  /**
   * Set when the address names the computer that checks it: loopback, its own name, or one of
   * its own network addresses. Only then does that computer's hardware decide whether a model fits.
   */
  onThisComputer: Schema.optional(Schema.Boolean),
});
export type InferenceServerSnapshot = typeof InferenceServerSnapshot.Type;

/** Snapshots on the wire: one a client cannot read is dropped instead of failing the payload. */
export const InferenceServerSnapshots = ForwardCompatibleArray(InferenceServerSnapshot);
export type InferenceServerSnapshots = typeof InferenceServerSnapshots.Type;

/** Why Workshop's gateway stopped a reply: it repeated itself, only reasoned, went quiet, or hit the max duration ceiling. */
export const InferenceStopReason = Schema.Literals([
  "loop",
  "reasoning-limit",
  "idle",
  "max-duration",
]);
export type InferenceStopReason = typeof InferenceStopReason.Type;

/** The latest reply Workshop's gateway stopped in a thread. */
export const InferenceThreadStop = Schema.Struct({
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
  reason: InferenceStopReason,
  at: IsoDateTime,
});
export type InferenceThreadStop = typeof InferenceThreadStop.Type;

/** A stop for a reason this client does not know reads as none, instead of failing the reply. */
export const InferenceThreadStopReply = Schema.Struct({
  stop: ForwardCompatibleNullable(InferenceThreadStop),
});

const Distribution = Schema.Struct({
  n: NonNegativeInt,
  p50: Schema.NullOr(Schema.Number),
  p95: Schema.NullOr(Schema.Number),
});

export const InferenceUsageWindow = Schema.Literals(["24h", "7d"]);
export type InferenceUsageWindow = typeof InferenceUsageWindow.Type;

/**
 * Measured by the inference gateway; requests that bypass it are not included. Missing
 * measurements are excluded from n. Never carries prompt or response text.
 */
export const InferenceUsageRow = Schema.Struct({
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
  purpose: InferenceRequestPurpose,
  requests: NonNegativeInt,
  failed: NonNegativeInt,
  promptTokens: NonNegativeInt,
  cachedPromptTokens: NonNegativeInt,
  /** Prompt tokens of the requests whose server reported cache usage; the denominator for a cached share. */
  promptTokensWithCacheData: Schema.optional(NonNegativeInt),
  completionTokens: NonNegativeInt,
  queueWaitMs: Distribution,
  ttftMs: Distribution,
  decodeTokensPerSecond: Distribution,
});
export type InferenceUsageRow = typeof InferenceUsageRow.Type;

export const InferenceUsageSummary = Schema.Struct({
  window: InferenceUsageWindow,
  generatedAt: IsoDateTime,
  /** A row a client cannot read is dropped instead of failing the summary. */
  rows: ForwardCompatibleArray(InferenceUsageRow),
});
export type InferenceUsageSummary = typeof InferenceUsageSummary.Type;

/** The latest gateway request a thread made, for its prompt budget. */
export const InferenceThreadLastRequest = Schema.Struct({
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
  completedAt: IsoDateTime,
  promptTokens: Schema.NullOr(NonNegativeInt),
  cachedPromptTokens: Schema.NullOr(NonNegativeInt),
  completionTokens: Schema.NullOr(NonNegativeInt),
  queueWaitMs: Schema.NullOr(NonNegativeInt),
  ttftMs: Schema.NullOr(NonNegativeInt),
  decodeTokensPerSecond: Schema.NullOr(Schema.Number),
  /** Set when the request went to a fallback because this server could not take it. */
  fallbackFrom: Schema.optional(InferenceServerId),
  /** Set when Workshop's gateway stopped the reply; a reason this client does not know reads as absent. */
  stopReason: ForwardCompatibleOptional(InferenceStopReason),
  /** Compared with the thread's previous request; absent when there is none or it was not measured. */
  staticPrefixChanged: Schema.optional(Schema.Boolean),
  serverChanged: Schema.optional(Schema.Boolean),
});
export type InferenceThreadLastRequest = typeof InferenceThreadLastRequest.Type;

export const InferenceImageCheckInput = Schema.Struct({
  serverId: InferenceServerId,
  model: TrimmedNonEmptyString,
});
export type InferenceImageCheckInput = typeof InferenceImageCheckInput.Type;

const InferenceImageCheckOutcome = Schema.Literals(["supported", "unsupported", "unknown"]);
type InferenceImageCheckOutcome = typeof InferenceImageCheckOutcome.Type;
const isInferenceImageCheckOutcome = Schema.is(InferenceImageCheckOutcome);

/**
 * `unknown` means the check could not finish, not that the model reads text only. An outcome a
 * newer server names reads as `unknown`, so the caller shows its detail instead of failing.
 */
export const InferenceImageCheckResult = Schema.Struct({
  outcome: Schema.String.pipe(
    Schema.decodeTo(
      InferenceImageCheckOutcome,
      SchemaTransformation.transform({
        decode: (raw: string): InferenceImageCheckOutcome =>
          isInferenceImageCheckOutcome(raw) ? raw : "unknown",
        encode: (outcome: InferenceImageCheckOutcome): string => outcome,
      }),
    ),
  ),
  detail: Schema.String,
});
export type InferenceImageCheckResult = typeof InferenceImageCheckResult.Type;

/**
 * A model server found listening on this computer's loopback. Discovery sends no API key, so a
 * server that lists its models only to callers with one reports `needsKey` and no models.
 */
export const InferenceDiscoveredServer = Schema.Struct({
  /** Always the loopback address that answered, such as http://127.0.0.1:11434/v1. */
  baseUrl: TrimmedNonEmptyString,
  engine: Schema.optional(TrimmedNonEmptyString),
  needsKey: Schema.optional(Schema.Boolean),
  models: ForwardCompatibleArray(InferenceServerModel),
  /** Protocols the server answered under its base URL; absent when none were confirmed. */
  apiProtocols: Schema.optional(ForwardCompatibleArray(InferenceApiProtocol)),
  /** The registered server already at this address, if any. */
  registeredServerId: Schema.optional(InferenceServerId),
});
export type InferenceDiscoveredServer = typeof InferenceDiscoveredServer.Type;

export const InferenceDiscoveryOptions = Schema.Struct({
  /**
   * Opt-in arbitrary listening port probing (up to 48 loopback ports).
   * Defaults to `false` so Workshop only probes well-known local LLM ports unless explicitly requested.
   */
  scanArbitraryPorts: Schema.optional(Schema.Boolean),
});
export type InferenceDiscoveryOptions = typeof InferenceDiscoveryOptions.Type;

export const InferenceDiscoveryResult = Schema.Struct({
  /** Most useful first: servers listing models before ones needing a key, well-known ports first. */
  servers: ForwardCompatibleArray(InferenceDiscoveredServer),
  /** False when this computer's listening sockets were not searched or could not be read. */
  searchedListeningPorts: Schema.Boolean,
});
export type InferenceDiscoveryResult = typeof InferenceDiscoveryResult.Type;

/** A graphics card with its own memory, as its driver reports it. */
export const ComputerGpu = Schema.Struct({
  name: TrimmedNonEmptyString,
  memoryBytes: NonNegativeInt,
});
export type ComputerGpu = typeof ComputerGpu.Type;

/**
 * What the computer running the Workshop server has for running models. It changes only when the
 * hardware does, apart from `freeDiskBytes`.
 */
export const ComputerHardware = Schema.Struct({
  totalMemoryBytes: NonNegativeInt,
  /** Apple silicon: the GPU uses the same memory as everything else, up to a share of it. */
  unifiedMemory: Schema.Boolean,
  /** The processor's name, such as "Apple M3 Max"; reported where it says which GPU the chip has. */
  chip: Schema.optional(TrimmedNonEmptyString),
  /** Graphics cards with their own memory; empty when none were found or the driver can't be asked. */
  gpus: ForwardCompatibleArray(ComputerGpu),
  /** Free space on the volume holding the Workshop home; absent when it could not be read. */
  freeDiskBytes: Schema.optional(NonNegativeInt),
});
export type ComputerHardware = typeof ComputerHardware.Type;

/**
 * A model in Ollama's own registry: `qwen3-coder:30b` or `user/model:tag`. Ollama takes a name
 * with a second `/` (or a scheme) as `host/namespace/model` and downloads from that host, so those
 * are refused: a client can't point the server's Ollama at another registry.
 */
const INFERENCE_MODEL_PULL_NAME_PATTERN =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)?(?::[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

/** Downloads a model into an Ollama server on the Workshop server's own loopback. */
export const InferenceModelPullInput = Schema.Struct({
  /** A discovered loopback address, such as http://127.0.0.1:11434/v1. */
  baseUrl: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString.check(
    Schema.isMaxLength(200),
    Schema.isPattern(INFERENCE_MODEL_PULL_NAME_PATTERN),
  ),
});
export type InferenceModelPullInput = typeof InferenceModelPullInput.Type;

/**
 * One step of a pull. Bytes are summed over the model's parts that have reported a size so far,
 * so the total can grow as Ollama starts each part. `done` is set on the last event only.
 */
export const InferenceModelPullProgress = Schema.Struct({
  /** Ollama's own words for the step, such as "pulling manifest". */
  status: Schema.String,
  completedBytes: Schema.optional(NonNegativeInt),
  totalBytes: Schema.optional(NonNegativeInt),
  done: Schema.optional(Schema.Boolean),
});
export type InferenceModelPullProgress = typeof InferenceModelPullProgress.Type;

export class InferenceModelPullError extends Schema.TaggedError<InferenceModelPullError>()(
  "InferenceModelPullError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
