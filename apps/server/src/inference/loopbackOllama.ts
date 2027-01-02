// @effect-diagnostics globalFetch:off - Bounded loopback-only Ollama discovery/unload helper with redirect: "error".
// @effect-diagnostics globalDate:off - Timestamp for synthetic discovered Ollama server snapshot.
/**
 * Strict loopback-only Ollama discovery & unload helpers for fresh installs where native Ollama
 * is running on `127.0.0.1:11434` before the user has registered it in `InferenceServerRegistry`.
 *
 * Security invariants:
 * - Only credential-free HTTP(S) loopback URLs (`parseStrictLoopbackUrl`) are ever contacted.
 * - Every `fetch` passes `redirect: "error"` and an explicit bounded `AbortSignal.timeout`.
 * - Responses are bounded to 256 KiB before JSON parsing.
 *
 * @module inference/loopbackOllama
 */
import {
  type InferenceApiProtocol,
  InferenceServerId,
  type InferenceServerModel,
  type InferenceServerSnapshot,
} from "@alstead/contracts";

import { parseStrictLoopbackUrl } from "./loopbackUrl.ts";

export const DEFAULT_LOOPBACK_OLLAMA_URL = "http://127.0.0.1:11434";
export const AUTO_DISCOVERED_OLLAMA_SERVER_ID = InferenceServerId.make("ollama-loopback");
const DISCOVERY_TIMEOUT_MS = 2_500;
const PROTOCOL_PROBE_TIMEOUT_MS = 1_200;
const UNLOAD_TIMEOUT_MS = 5_000;
const MAX_TAGS_RESPONSE_BYTES = 256 * 1024;
const MAX_PROTOCOL_PROBE_BYTES = 16 * 1024;

const UNSUPPORTED_ROUTE_BODY =
  /\b(404|not found|unknown route|unknown path|unsupported endpoint|no route|method not allowed)\b/i;
const RESPONSES_REQUIRED_FIELD_BODY =
  /\b(model|input)\b.{0,24}\b(required|missing)\b|\bmissing\b.{0,24}\b(model|input)\b/i;

function isStructuredResponsesValidation400(body: string): boolean {
  if (UNSUPPORTED_ROUTE_BODY.test(body)) return false;
  try {
    const parsed = JSON.parse(body) as { readonly error?: unknown };
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.error !== "object" ||
      parsed.error === null
    ) {
      return false;
    }
    const err = parsed.error as {
      readonly type?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
    };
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

async function probeLoopbackProtocol(
  origin: string,
  protocol: InferenceApiProtocol,
  path: string,
  fetchImpl: typeof fetch,
  parentSignal: AbortSignal | undefined,
): Promise<boolean> {
  if (parentSignal?.aborted) return false;
  const timeoutSignal = AbortSignal.timeout(PROTOCOL_PROBE_TIMEOUT_MS);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await fetchImpl(`${origin}/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: "{}",
      redirect: "error",
      signal,
    });
    const status = response.status;
    if (status >= 200 && status < 300) {
      void response.body?.cancel().catch(() => undefined);
      return true;
    }
    if (protocol === "responses") {
      if (status === 400) {
        const body = await readBoundedText(response, MAX_PROTOCOL_PROBE_BYTES);
        return isStructuredResponsesValidation400(body);
      }
      if (status === 422) {
        const body = await readBoundedText(response, MAX_PROTOCOL_PROBE_BYTES);
        return body.trim() === "" || !UNSUPPORTED_ROUTE_BODY.test(body);
      }
      void response.body?.cancel().catch(() => undefined);
      return false;
    }
    void response.body?.cancel().catch(() => undefined);
    return status === 400 || status === 422;
  } catch {
    return false;
  }
}

interface OllamaTagsEntry {
  readonly name?: unknown;
  readonly model?: unknown;
  readonly size?: unknown;
  readonly details?: {
    readonly quantization_level?: unknown;
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) break;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

/**
 * Probes a strict loopback Ollama endpoint (`GET /api/tags`) with `redirect: "error"` and returns
 * a ready `InferenceServerSnapshot` if at least one model is installed, or `null` otherwise.
 */
export async function discoverLoopbackOllamaServer(options?: {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly nowIso?: () => string;
  readonly signal?: AbortSignal;
}): Promise<InferenceServerSnapshot | null> {
  const rawBaseUrl = options?.baseUrl ?? DEFAULT_LOOPBACK_OLLAMA_URL;
  const parsed = parseStrictLoopbackUrl(rawBaseUrl);
  if (parsed === null) {
    return null;
  }
  if (options?.signal?.aborted) {
    return null;
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.floor(options?.timeoutMs ?? DISCOVERY_TIMEOUT_MS));
  const origin = parsed.origin;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetchImpl(`${origin}/api/tags`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const rawText = await readBoundedText(response, MAX_TAGS_RESPONSE_BYTES);
    const json = JSON.parse(rawText) as { readonly models?: unknown };
    if (!Array.isArray(json.models) || json.models.length === 0) {
      return null;
    }

    const models: Array<InferenceServerModel> = [];
    for (const raw of json.models as ReadonlyArray<OllamaTagsEntry>) {
      if (typeof raw !== "object" || raw === null) continue;
      const modelId =
        typeof raw.name === "string" && raw.name.trim() !== ""
          ? raw.name.trim()
          : typeof raw.model === "string" && raw.model.trim() !== ""
            ? raw.model.trim()
            : undefined;
      if (modelId === undefined) continue;
      const sizeBytes =
        typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0
          ? Math.floor(raw.size)
          : undefined;
      const quantization =
        typeof raw.details?.quantization_level === "string" &&
        raw.details.quantization_level.trim() !== ""
          ? raw.details.quantization_level.trim()
          : undefined;
      models.push({
        id: modelId,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(quantization !== undefined ? { quantization } : {}),
      });
    }

    if (models.length === 0) {
      return null;
    }

    models.sort(
      (a, b) => (a.sizeBytes ?? Number.MAX_SAFE_INTEGER) - (b.sizeBytes ?? Number.MAX_SAFE_INTEGER),
    );

    // Probe supported OpenAI-compatible protocols so gateway routing never treats loopback Ollama
    // as fail-open (`apiProtocols: undefined`) for `/v1/responses`.
    const [supportsChat, supportsResponses] = await Promise.all([
      probeLoopbackProtocol(origin, "chat-completions", "chat/completions", fetchImpl, signal),
      probeLoopbackProtocol(origin, "responses", "responses", fetchImpl, signal),
    ]);
    const apiProtocols: Array<InferenceApiProtocol> = [];
    if (supportsChat) apiProtocols.push("chat-completions");
    if (supportsResponses) apiProtocols.push("responses");
    if (apiProtocols.length === 0) {
      // Ollama exposes OpenAI-compatible chat completions on `/v1/chat/completions` by baseline;
      // never fail-open `"responses"` unless explicitly confirmed.
      apiProtocols.push("chat-completions");
    }

    return {
      id: AUTO_DISCOVERED_OLLAMA_SERVER_ID,
      displayName: "Local Ollama",
      baseUrl: `${origin}/v1`,
      enabled: true,
      status: "ready",
      engine: "Ollama",
      onThisComputer: true,
      apiProtocols,
      checkedAt: options?.nowIso?.() ?? new Date().toISOString(),
      models,
    };
  } catch {
    return null;
  }
}

interface LoopbackOpenAiSpec {
  readonly id: InferenceServerId;
  readonly url: string;
  readonly displayName: string;
  readonly defaultEngine: string;
}

const LOOPBACK_OPENAI_SPECS: ReadonlyArray<LoopbackOpenAiSpec> = [
  {
    id: InferenceServerId.make("llamacpp-loopback"),
    url: "http://127.0.0.1:8080",
    displayName: "Local llama.cpp",
    defaultEngine: "llama.cpp",
  },
  {
    id: InferenceServerId.make("lmstudio-loopback"),
    url: "http://127.0.0.1:1234",
    displayName: "Local LM Studio",
    defaultEngine: "LM Studio",
  },
  {
    id: InferenceServerId.make("vllm-loopback"),
    url: "http://127.0.0.1:8000",
    displayName: "Local vLLM",
    defaultEngine: "vLLM",
  },
  {
    id: InferenceServerId.make("sglang-loopback"),
    url: "http://127.0.0.1:30000",
    displayName: "Local SGLang",
    defaultEngine: "SGLang",
  },
];

async function discoverLoopbackOpenAiServer(
  spec: LoopbackOpenAiSpec,
  options?: {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly nowIso?: () => string;
    readonly signal?: AbortSignal;
  },
): Promise<InferenceServerSnapshot | null> {
  const parsed = parseStrictLoopbackUrl(spec.url);
  if (parsed === null || options?.signal?.aborted) return null;

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.floor(options?.timeoutMs ?? 1_500));
  const origin = parsed.origin;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetchImpl(`${origin}/v1/models`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const rawText = await readBoundedText(response, MAX_TAGS_RESPONSE_BYTES);
    const json = JSON.parse(rawText) as { readonly data?: unknown };
    if (!Array.isArray(json.data) || json.data.length === 0) {
      return null;
    }

    const models: Array<InferenceServerModel> = [];
    let inferredEngine = spec.defaultEngine;
    for (const raw of json.data) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as {
        readonly id?: unknown;
        readonly owned_by?: unknown;
        readonly meta?: { readonly n_ctx_train?: unknown; readonly size?: unknown };
      };
      const id =
        typeof entry.id === "string" && entry.id.trim() !== "" ? entry.id.trim() : undefined;
      if (id === undefined) continue;
      if (typeof entry.owned_by === "string") {
        const ownerLower = entry.owned_by.toLowerCase();
        if (ownerLower.includes("llamacpp") || ownerLower.includes("llama.cpp")) {
          inferredEngine = "llama.cpp";
        } else if (ownerLower.includes("lmstudio") || ownerLower.includes("lm studio")) {
          inferredEngine = "LM Studio";
        } else if (ownerLower.includes("mlx")) {
          inferredEngine = "MLX";
        } else if (ownerLower.includes("vllm")) {
          inferredEngine = "vLLM";
        }
      }
      const trainedContextWindow =
        typeof entry.meta?.n_ctx_train === "number" &&
        Number.isFinite(entry.meta.n_ctx_train) &&
        entry.meta.n_ctx_train > 0
          ? Math.floor(entry.meta.n_ctx_train)
          : undefined;
      const sizeBytes =
        typeof entry.meta?.size === "number" &&
        Number.isFinite(entry.meta.size) &&
        entry.meta.size >= 0
          ? Math.floor(entry.meta.size)
          : undefined;
      models.push({
        id,
        ...(trainedContextWindow !== undefined ? { trainedContextWindow } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      });
    }

    if (models.length === 0) return null;

    const [supportsChat, supportsResponses] = await Promise.all([
      probeLoopbackProtocol(origin, "chat-completions", "chat/completions", fetchImpl, signal),
      probeLoopbackProtocol(origin, "responses", "responses", fetchImpl, signal),
    ]);
    const apiProtocols: Array<InferenceApiProtocol> = [];
    if (supportsChat) apiProtocols.push("chat-completions");
    if (supportsResponses) apiProtocols.push("responses");
    if (apiProtocols.length === 0) {
      apiProtocols.push("chat-completions");
    }

    return {
      id: spec.id,
      displayName:
        inferredEngine === spec.defaultEngine ? spec.displayName : `Local ${inferredEngine}`,
      baseUrl: `${origin}/v1`,
      enabled: true,
      status: "ready",
      engine: inferredEngine,
      onThisComputer: true,
      apiProtocols,
      checkedAt: options?.nowIso?.() ?? new Date().toISOString(),
      models,
    };
  } catch {
    return null;
  }
}

/**
 * Probes well-known strict-loopback local inference servers (Ollama on 11434, llama.cpp on 8080,
 * LM Studio on 1234, vLLM on 8000, SGLang on 30000) and returns every ready server serving at
 * least one model. An empty Ollama instance never masks a running llama.cpp or LM Studio server.
 */
export async function discoverLoopbackInferenceServers(options?: {
  readonly ollamaBaseUrl?: string | null;
  readonly existingBaseUrls?: ReadonlyArray<string>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly nowIso?: () => string;
  readonly signal?: AbortSignal;
}): Promise<ReadonlyArray<InferenceServerSnapshot>> {
  const existingOrigins = new Set<string>();
  for (const raw of options?.existingBaseUrls ?? []) {
    const parsed = parseStrictLoopbackUrl(raw);
    if (parsed !== null) existingOrigins.add(parsed.origin);
  }

  const probes: Array<Promise<InferenceServerSnapshot | null>> = [];
  const ollamaUrl =
    options?.ollamaBaseUrl === undefined ? DEFAULT_LOOPBACK_OLLAMA_URL : options.ollamaBaseUrl;
  if (ollamaUrl !== null) {
    const parsedOllama = parseStrictLoopbackUrl(ollamaUrl);
    if (parsedOllama === null) {
      // Fail closed if caller explicitly configured a non-loopback Ollama base URL.
      return [];
    }
    if (!existingOrigins.has(parsedOllama.origin)) {
      probes.push(
        discoverLoopbackOllamaServer({
          baseUrl: ollamaUrl,
          ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        }),
      );
    }
  }

  for (const spec of LOOPBACK_OPENAI_SPECS) {
    const parsed = parseStrictLoopbackUrl(spec.url);
    if (parsed === null || existingOrigins.has(parsed.origin)) continue;
    probes.push(
      discoverLoopbackOpenAiServer(spec, {
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: Math.min(options.timeoutMs, 1_500) }
          : {}),
        ...(options?.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      }),
    );
  }

  const settled = await Promise.all(probes);
  const seenOrigins = new Set<string>();
  const results: Array<InferenceServerSnapshot> = [];
  for (const snap of settled) {
    if (snap === null || snap.models.length === 0) continue;
    const parsed = parseStrictLoopbackUrl(snap.baseUrl);
    const key = parsed?.origin ?? snap.baseUrl;
    if (seenOrigins.has(key)) continue;
    seenOrigins.add(key);
    results.push(snap);
  }
  return results;
}

/**
 * Unloads a model from a strict loopback Ollama endpoint (`POST /api/generate`, `keep_alive: 0`)
 * with `redirect: "error"`. Never contacts non-loopback hosts.
 */
export async function unloadLoopbackOllamaModel(options: {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const parsed = parseStrictLoopbackUrl(options.baseUrl);
  if (parsed === null || options.signal?.aborted) {
    return false;
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? UNLOAD_TIMEOUT_MS));
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  try {
    const response = await fetchImpl(`${parsed.origin}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: options.modelId, keep_alive: 0 }),
      redirect: "error",
      signal,
    });
    void response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
