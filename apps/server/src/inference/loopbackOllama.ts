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
  InferenceServerId,
  type InferenceServerModel,
  type InferenceServerSnapshot,
} from "@t3tools/contracts";

import { parseStrictLoopbackUrl } from "./loopbackUrl.ts";

export const DEFAULT_LOOPBACK_OLLAMA_URL = "http://127.0.0.1:11434";
export const AUTO_DISCOVERED_OLLAMA_SERVER_ID = InferenceServerId.make("ollama-loopback");
const DISCOVERY_TIMEOUT_MS = 2_500;
const UNLOAD_TIMEOUT_MS = 5_000;
const MAX_TAGS_RESPONSE_BYTES = 256 * 1024;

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
}): Promise<InferenceServerSnapshot | null> {
  const rawBaseUrl = options?.baseUrl ?? DEFAULT_LOOPBACK_OLLAMA_URL;
  const parsed = parseStrictLoopbackUrl(rawBaseUrl);
  if (parsed === null) {
    return null;
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.floor(options?.timeoutMs ?? DISCOVERY_TIMEOUT_MS));
  const origin = parsed.origin;

  try {
    const response = await fetchImpl(`${origin}/api/tags`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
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

    return {
      id: AUTO_DISCOVERED_OLLAMA_SERVER_ID,
      displayName: "Local Ollama",
      baseUrl: `${origin}/v1`,
      enabled: true,
      status: "ready",
      engine: "Ollama",
      onThisComputer: true,
      checkedAt: options?.nowIso?.() ?? new Date().toISOString(),
      models,
    };
  } catch {
    return null;
  }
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
}): Promise<boolean> {
  const parsed = parseStrictLoopbackUrl(options.baseUrl);
  if (parsed === null) {
    return false;
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? UNLOAD_TIMEOUT_MS));
  try {
    const response = await fetchImpl(`${parsed.origin}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: options.modelId, keep_alive: 0 }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    void response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
