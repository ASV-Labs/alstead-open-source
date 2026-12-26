/** Wire protocols the gateway forwards. */
export type InferenceApi = "chat-completions" | "completions" | "responses" | "messages";

export interface InferenceUsage {
  /** Every prompt token, cached ones included. */
  readonly promptTokens: number | null;
  readonly cachedPromptTokens: number | null;
  readonly completionTokens: number | null;
}

export interface NativeInferenceTimings {
  /** Native engine decode throughput in tok/s (Ollama eval_count/eval_duration or llama.cpp timings.predicted_per_second). */
  readonly decodeTokensPerSecond: number | null;
  /** Native engine prompt evaluation duration in milliseconds (when reported). */
  readonly promptEvalMs: number | null;
  /** Native engine token decode duration in milliseconds (when reported). */
  readonly evalMs: number | null;
  /** Native engine evaluated output token count (when reported). */
  readonly evalCount: number | null;
}

export interface UsageMeter {
  /** Returns true when this chunk carried the response's first generated content. */
  readonly push: (chunk: Uint8Array) => boolean;
  /** Whether a stream reached its protocol's terminal event; clients may disconnect right after it. */
  readonly finished: () => boolean;
  readonly finish: () => InferenceUsage;
  /** Native Ollama / llama.cpp engine timing metrics captured from the stream or body. */
  readonly timings: () => NativeInferenceTimings;
  /** The upstream's id for a Responses API response, which later requests may reference. */
  readonly responseId: () => string | undefined;
}

// Accounting never holds more than this per SSE line or per non-streaming body.
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const MAX_BODY_CHARS = 4 * 1024 * 1024;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const field = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const nonEmpty = (value: unknown) =>
  (typeof value === "string" && value.length > 0) || (Array.isArray(value) && value.length > 0);

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

const nonNegativeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

interface Tally {
  prompt?: number;
  cached?: number;
  completion?: number;
  terminal?: boolean;
  responseId?: string;
  nativeDecodeTps?: number;
  nativePromptEvalMs?: number;
  nativeEvalMs?: number;
  nativeEvalCount?: number;
}

/**
 * Extracts native local-engine timing fields from Ollama (`eval_count`, `eval_duration`,
 * `prompt_eval_count`, `prompt_eval_duration`) and llama.cpp (`timings.predicted_per_second`,
 * `timings.predicted_ms`, `timings.predicted_n`, `timings.prompt_ms`).
 */
function readNativeTimings(source: unknown, tally: Tally) {
  if (!isRecord(source)) return;

  // Ollama native timing fields (durations in nanoseconds)
  const evalCount = count(source.eval_count);
  const evalDurationNs = positiveNumber(source.eval_duration);
  const promptEvalCount = count(source.prompt_eval_count);
  const promptEvalDurationNs = nonNegativeNumber(source.prompt_eval_duration);

  if (promptEvalCount !== undefined && tally.prompt === undefined) {
    tally.prompt = promptEvalCount;
  }
  if (evalCount !== undefined) {
    tally.nativeEvalCount = evalCount;
    if (tally.completion === undefined) tally.completion = evalCount;
  }
  if (promptEvalDurationNs !== undefined) {
    tally.nativePromptEvalMs = Number((promptEvalDurationNs / 1e6).toFixed(1));
  }
  if (evalDurationNs !== undefined) {
    tally.nativeEvalMs = Number((evalDurationNs / 1e6).toFixed(1));
    if (evalCount !== undefined && evalCount > 0) {
      const tps = Number((evalCount / (evalDurationNs / 1e9)).toFixed(1));
      if (Number.isFinite(tps) && tps > 0) tally.nativeDecodeTps = tps;
    }
  }

  // llama.cpp `timings` object (durations in milliseconds)
  const timings = source.timings;
  if (isRecord(timings)) {
    const predictedTps = positiveNumber(timings.predicted_per_second);
    const predictedMs = positiveNumber(timings.predicted_ms);
    const predictedN = count(timings.predicted_n);
    const promptMs = nonNegativeNumber(timings.prompt_ms);
    const promptN = count(timings.prompt_n);

    if (promptN !== undefined && tally.prompt === undefined) {
      tally.prompt = promptN;
    }
    if (predictedN !== undefined) {
      tally.nativeEvalCount = predictedN;
      if (tally.completion === undefined) tally.completion = predictedN;
    }
    if (promptMs !== undefined) {
      tally.nativePromptEvalMs = Number(promptMs.toFixed(1));
    }
    if (predictedMs !== undefined) {
      tally.nativeEvalMs = Number(predictedMs.toFixed(1));
    }
    if (predictedTps !== undefined) {
      tally.nativeDecodeTps = Number(predictedTps.toFixed(1));
    } else if (predictedN !== undefined && predictedN > 0 && predictedMs !== undefined) {
      const tps = Number((predictedN / (predictedMs / 1_000)).toFixed(1));
      if (Number.isFinite(tps) && tps > 0) tally.nativeDecodeTps = tps;
    }
  }
}

function readResponseId(response: unknown, tally: Tally) {
  const id = field(response, "id");
  if (typeof id === "string" && id !== "") tally.responseId = id;
}

/** OpenAI chat and legacy completions. */
function readOpenAiUsage(usage: unknown, tally: Tally) {
  if (!isRecord(usage)) return;
  const prompt = count(usage.prompt_tokens);
  const completion = count(usage.completion_tokens);
  if (prompt !== undefined) tally.prompt = prompt;
  if (completion !== undefined) tally.completion = completion;
  const cached = count(field(usage, "prompt_tokens_details", "cached_tokens"));
  if (cached !== undefined) tally.cached = cached;
}

function readResponsesUsage(usage: unknown, tally: Tally) {
  if (!isRecord(usage)) return;
  const prompt = count(usage.input_tokens);
  const completion = count(usage.output_tokens);
  if (prompt !== undefined) tally.prompt = prompt;
  if (completion !== undefined) tally.completion = completion;
  const cached = count(field(usage, "input_tokens_details", "cached_tokens"));
  if (cached !== undefined) tally.cached = cached;
}

/** Anthropic's input_tokens excludes cache reads and writes; the prompt is their sum. */
function readAnthropicUsage(usage: unknown, tally: Tally) {
  if (!isRecord(usage)) return;
  const input = count(usage.input_tokens);
  const read = count(usage.cache_read_input_tokens);
  const written = count(usage.cache_creation_input_tokens);
  if (input !== undefined) tally.prompt = input + (read ?? 0) + (written ?? 0);
  if (read !== undefined) tally.cached = read;
  const completion = count(usage.output_tokens);
  if (completion !== undefined) tally.completion = completion;
}

/** Where a piece of generated text goes: the answer, the model's reasoning, or a tool call. */
export type DeltaChannel = "answer" | "reasoning" | "tool";

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/** The generated text one streamed event adds, by channel. */
function readDeltas(
  api: InferenceApi,
  event: unknown,
): ReadonlyArray<readonly [DeltaChannel, string]> {
  if (!isRecord(event)) return [];
  switch (api) {
    case "completions": {
      const choices = Array.isArray(event.choices) ? event.choices : [];
      return choices.map((choice) => ["answer", asText(field(choice, "text"))] as const);
    }
    case "chat-completions": {
      const choices = Array.isArray(event.choices) ? event.choices : [];
      return choices.flatMap((choice) => {
        const delta = field(choice, "delta");
        const calls = field(delta, "tool_calls");
        return [
          ["answer", asText(field(delta, "content"))] as const,
          [
            "reasoning",
            asText(field(delta, "reasoning_content")) + asText(field(delta, "reasoning")),
          ] as const,
          ...(Array.isArray(calls)
            ? calls.map(
                (call) => ["tool", asText(field(call, "function", "arguments")) || " "] as const,
              )
            : []),
        ];
      });
    }
    case "responses": {
      const type = typeof event.type === "string" ? event.type : "";
      if (!type.endsWith(".delta")) return [];
      const delta = asText(event.delta);
      return [
        [
          type === "response.output_text.delta" || type === "response.refusal.delta"
            ? "answer"
            : type.includes("reasoning")
              ? "reasoning"
              : "tool",
          delta,
        ] as const,
      ];
    }
    case "messages": {
      if (event.type !== "content_block_delta") return [];
      const delta = field(event, "delta");
      const kind = field(delta, "type");
      return kind === "text_delta"
        ? [["answer", asText(field(delta, "text"))] as const]
        : kind === "thinking_delta"
          ? [["reasoning", asText(field(delta, "thinking"))] as const]
          : [["tool", asText(field(delta, "partial_json")) || " "] as const];
    }
  }
}

/** Reads one streamed event; returns true when it carries generated content. */
function readEvent(api: InferenceApi, event: unknown, tally: Tally): boolean {
  if (!isRecord(event)) return false;
  readNativeTimings(event, tally);
  switch (api) {
    case "chat-completions":
    case "completions": {
      if (event.usage !== undefined && event.usage !== null) readOpenAiUsage(event.usage, tally);
      const choices = Array.isArray(event.choices) ? event.choices : [];
      if (choices.some((choice) => typeof field(choice, "finish_reason") === "string")) {
        tally.terminal = true;
      }
      return choices.some((choice) => {
        if (api === "completions") return nonEmpty(field(choice, "text"));
        const delta = field(choice, "delta");
        return (
          nonEmpty(field(delta, "content")) ||
          nonEmpty(field(delta, "reasoning_content")) ||
          nonEmpty(field(delta, "reasoning")) ||
          nonEmpty(field(delta, "tool_calls"))
        );
      });
    }
    case "responses": {
      const type = typeof event.type === "string" ? event.type : "";
      if (type === "response.created" || type === "response.completed") {
        readResponseId(event.response, tally);
      }
      if (
        type === "response.completed" ||
        type === "response.incomplete" ||
        type === "response.failed"
      ) {
        readResponsesUsage(field(event, "response", "usage"), tally);
        tally.terminal = true;
      }
      return type.endsWith(".delta") && nonEmpty(event.delta);
    }
    case "messages": {
      if (event.type === "message_start")
        readAnthropicUsage(field(event, "message", "usage"), tally);
      if (event.type === "message_delta") {
        // Cumulative output; message_start already carried the prompt.
        const completion = count(field(event, "usage", "output_tokens"));
        if (completion !== undefined) tally.completion = completion;
      }
      if (event.type === "message_stop") tally.terminal = true;
      return event.type === "content_block_delta";
    }
  }
}

function readBody(api: InferenceApi, body: unknown, tally: Tally) {
  readNativeTimings(body, tally);
  const usage = field(body, "usage");
  if (api === "responses") {
    readResponsesUsage(usage, tally);
    readResponseId(body, tally);
  } else if (api === "messages") readAnthropicUsage(usage, tally);
  else readOpenAiUsage(usage, tally);
}

/**
 * Tees a response body into usage counts. Never throws: anything it cannot read reports as
 * unknown (null), and an oversized line or body is dropped rather than buffered.
 */
export function makeUsageMeter(
  api: InferenceApi,
  streaming: boolean,
  /** Sees each piece of generated text as it streams, for the gateway's watchdog. */
  onDelta?: (channel: DeltaChannel, text: string) => void,
): UsageMeter {
  const decoder = new TextDecoder();
  const tally: Tally = {};
  let pending = "";
  let skippingLine = false;
  let bodyTooLarge = false;
  let sawContent = false;

  const readLine = (line: string): boolean => {
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5).trim();
    if (data === "[DONE]") tally.terminal = true;
    if (data === "" || data === "[DONE]") return false;
    const event = parseJson(data);
    if (onDelta !== undefined) {
      for (const [channel, piece] of readDeltas(api, event)) {
        if (piece.length > 0) onDelta(channel, piece);
      }
    }
    return readEvent(api, event, tally);
  };

  const push = (chunk: Uint8Array): boolean => {
    const text = decoder.decode(chunk, { stream: true });
    if (!streaming) {
      if (bodyTooLarge) return false;
      if (pending.length + text.length > MAX_BODY_CHARS) {
        bodyTooLarge = true;
        pending = "";
      } else {
        pending += text;
      }
      return false;
    }
    let content = false;
    let start = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
      const piece = text.slice(start, newline);
      start = newline + 1;
      if (skippingLine) {
        skippingLine = false;
        pending = "";
        continue;
      }
      const line = (pending + piece).replace(/\r$/, "");
      pending = "";
      if (readLine(line)) content = true;
    }
    if (!skippingLine) {
      pending += text.slice(start);
      if (pending.length > MAX_LINE_CHARS) {
        skippingLine = true;
        pending = "";
      }
    }
    if (content && !sawContent) {
      sawContent = true;
      return true;
    }
    return false;
  };

  const finish = (): InferenceUsage => {
    const rest = decoder.decode();
    if (streaming) {
      if (!skippingLine) readLine((pending + rest).trim());
    } else if (!bodyTooLarge && pending.length + rest.length <= MAX_BODY_CHARS) {
      readBody(api, parseJson(pending + rest), tally);
    }
    pending = "";
    return {
      promptTokens: tally.prompt ?? null,
      cachedPromptTokens: tally.cached ?? null,
      completionTokens: tally.completion ?? null,
    };
  };

  const timings = (): NativeInferenceTimings => ({
    decodeTokensPerSecond: tally.nativeDecodeTps ?? null,
    promptEvalMs: tally.nativePromptEvalMs ?? null,
    evalMs: tally.nativeEvalMs ?? null,
    evalCount: tally.nativeEvalCount ?? null,
  });

  return {
    push,
    finished: () => tally.terminal === true,
    finish,
    timings,
    responseId: () => tally.responseId,
  };
}

export interface DecodeSpeedSample {
  readonly serverId: string;
  readonly model: string;
  readonly tokensPerSecond: number;
  readonly recordedAt: number;
}

const MAX_DECODE_SPEED_SAMPLES = 32;
const recentDecodeSpeeds: Array<DecodeSpeedSample> = [];

/** Records a completed local inference decode rate for live compute telemetry. */
export function recordRecentDecodeSpeed(sample: {
  readonly serverId: string;
  readonly model: string;
  readonly completionTokens: number | null;
  readonly decodeMs: number | null;
  /** Native engine decode throughput (e.g. Ollama eval_count/eval_duration or llama.cpp predicted_per_second). */
  readonly nativeTokensPerSecond?: number | null;
  readonly recordedAt?: number;
}): number | null {
  let tokensPerSecond: number | null = null;
  if (
    typeof sample.nativeTokensPerSecond === "number" &&
    Number.isFinite(sample.nativeTokensPerSecond) &&
    sample.nativeTokensPerSecond > 0
  ) {
    tokensPerSecond = Number(sample.nativeTokensPerSecond.toFixed(1));
  } else if (
    sample.completionTokens !== null &&
    sample.decodeMs !== null &&
    Number.isFinite(sample.completionTokens) &&
    Number.isFinite(sample.decodeMs) &&
    sample.completionTokens > 0 &&
    sample.decodeMs >= 100
  ) {
    // Exclude the first token already accounted for in TTFT (firstContentAt -> completedAt covers N - 1 tokens).
    const decodedTokens = Math.max(1, sample.completionTokens - 1);
    const computed = Number((decodedTokens / (sample.decodeMs / 1_000)).toFixed(1));
    if (Number.isFinite(computed) && computed > 0) {
      tokensPerSecond = computed;
    }
  }
  if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return null;
  }
  recentDecodeSpeeds.push({
    serverId: sample.serverId,
    model: sample.model,
    tokensPerSecond,
    recordedAt: sample.recordedAt ?? Math.round(performance.now()),
  });
  while (recentDecodeSpeeds.length > MAX_DECODE_SPEED_SAMPLES) {
    recentDecodeSpeeds.shift();
  }
  return tokensPerSecond;
}

/** Returns the most recent measured decode tok/s (optionally scoped to server/model), or null. */
export function getRecentDecodeTokensPerSecond(filter?: {
  readonly serverId?: string;
  readonly model?: string;
}): number | null {
  for (let i = recentDecodeSpeeds.length - 1; i >= 0; i -= 1) {
    const entry = recentDecodeSpeeds[i]!;
    if (filter?.serverId !== undefined && entry.serverId !== filter.serverId) continue;
    if (filter?.model !== undefined && entry.model !== filter.model) continue;
    return entry.tokensPerSecond;
  }
  if (filter?.model !== undefined && filter.serverId !== undefined) {
    return getRecentDecodeTokensPerSecond({ serverId: filter.serverId });
  }
  if (filter?.serverId !== undefined || filter?.model !== undefined) {
    return recentDecodeSpeeds[recentDecodeSpeeds.length - 1]?.tokensPerSecond ?? null;
  }
  return null;
}

/** Resets in-memory decode rate telemetry samples (for unit tests). */
export function clearRecentDecodeSpeeds(): void {
  recentDecodeSpeeds.length = 0;
}
