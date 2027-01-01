// @effect-diagnostics globalFetch:off - Bounded strict HTTPS fetch with redirect: "error", 5s timeout, 512 KB cap, and zero cookies/identifiers.
import {
  estimateTokensPerSecond,
  trendingMatchesUseCase,
  type LocalModelsHardware,
  type LocalModelsTrendingInput,
  type LocalModelsTrendingResult,
  type PopularTrendingModel,
  rateFit,
} from "@alstead/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Settings from "../serverSettings.ts";
import { OLLAMA_TAG } from "./ollamaClient.ts";

export const ALLOWED_TRENDING_HOSTNAMES: ReadonlySet<string> = new Set([
  "huggingface.co",
  "ollama.com",
]);

export const TRENDING_TIMEOUT_MS = 5_000;
export const MAX_TRENDING_RESPONSE_BYTES = 512 * 1024;
export const TRENDING_CACHE_TTL_MS = 15 * 60 * 1000;

export const HUGGINGFACE_TRENDING_GGUF_URL =
  "https://huggingface.co/api/models?sort=trendingScore&direction=-1&limit=12&filter=gguf";
export const OLLAMA_LIBRARY_POPULAR_URL = "https://ollama.com/library?sort=popular";

const HuggingFaceModelSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  modelId: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  downloads: Schema.optional(Schema.Number),
  likes: Schema.optional(Schema.Number),
  tags: Schema.optional(Schema.Array(Schema.String)),
  pipeline_tag: Schema.optional(Schema.NullOr(Schema.String)),
});

const HuggingFaceTrendingResponseSchema = Schema.fromJsonString(
  Schema.Array(HuggingFaceModelSchema),
);

const decodeHfTrending = Schema.decodeUnknownSync(HuggingFaceTrendingResponseSchema);

const GB = 1_000_000_000;

export function isAllowedTrendingUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return ALLOWED_TRENDING_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function readBoundedUtf8(
  response: Response,
  maxBytes: number,
): Promise<{ readonly text: string; readonly exceeded: boolean }> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { text: "", exceeded: true };
    }
    return { text, exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (exceeded) return { text: "", exceeded: true };
  return { text: Buffer.concat(chunks, totalBytes).toString("utf8"), exceeded: false };
}

async function fetchAllowlistedText(
  url: string,
  accept: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }
> {
  if (!isAllowedTrendingUrl(url)) {
    return { ok: false, error: `Refused non-allowlisted trending URL.` };
  }
  if (signal?.aborted) {
    return { ok: false, error: "Trending request cancelled." };
  }
  const timeoutSignal = AbortSignal.timeout(TRENDING_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    // Zero user search terms, zero cookies, zero authorization headers, zero redirects.
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept },
      credentials: "omit",
      redirect: "error",
      signal: combined,
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, error: `Refused HTTP ${response.status} redirect from trending feed.` };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { ok: false, error: `Trending feed returned HTTP ${response.status}.` };
    }
    const { text, exceeded } = await readBoundedUtf8(response, MAX_TRENDING_RESPONSE_BYTES);
    if (exceeded) {
      return { ok: false, error: "Trending feed response exceeded 512 KB limit." };
    }
    return { ok: true, text };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error && err.message.trim() ? err.message : "Trending fetch failed.",
    };
  }
}

function parseParameterCountB(text: string): number | undefined {
  const match = /(?:^|[-_/:])(\d+(?:\.\d+)?)\s*[bB](?:$|[-_/:])/i.exec(text);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1000 ? parsed : undefined;
}

function estimateSizeBytesFromParams(paramsB: number | undefined): number | undefined {
  if (paramsB === undefined) return undefined;
  // Approximate Q4_K_M GGUF weight footprint (~0.62 GB per billion params).
  return Math.max(500_000_000, Math.round(paramsB * 0.62 * GB));
}

function extractModalityTags(
  id: string,
  tags: ReadonlyArray<string>,
  pipelineTag: string | null | undefined,
): ReadonlyArray<string> {
  const lower = `${id} ${tags.join(" ")} ${pipelineTag ?? ""}`.toLowerCase();
  const out = new Set<string>();
  if (
    lower.includes("vision") ||
    lower.includes("image-text-to-text") ||
    lower.includes("-vl") ||
    lower.includes("vl-")
  ) {
    out.add("vision");
  }
  if (lower.includes("coder") || lower.includes("code") || lower.includes("devstral")) {
    out.add("coding");
  }
  if (
    lower.includes("text-to-image") ||
    lower.includes("image-to-image") ||
    lower.includes("flux") ||
    lower.includes("z-image") ||
    lower.includes("sdxl") ||
    lower.includes("stable-diffusion")
  ) {
    out.add("image_generation");
  }
  if (
    lower.includes("text-to-video") ||
    lower.includes("image-to-video") ||
    lower.includes("wan2") ||
    lower.includes("ltx-video") ||
    lower.includes("hunyuanvideo") ||
    lower.includes("cogvideo")
  ) {
    out.add("video_generation");
  }
  if (lower.includes("abliterated") || lower.includes("uncensored")) {
    out.add("abliterated");
  }
  if (lower.includes("moe") || /a\d+b/i.test(id)) {
    out.add("moe");
  }
  if (out.size === 0) {
    out.add("general");
  }
  return [...out];
}

export function parseHuggingFaceTrendingModels(
  rawJson: string,
): ReadonlyArray<PopularTrendingModel> {
  let decoded: ReadonlyArray<typeof HuggingFaceModelSchema.Type>;
  try {
    decoded = decodeHfTrending(rawJson);
  } catch {
    return [];
  }
  const models: Array<PopularTrendingModel> = [];
  for (const raw of decoded) {
    const id = (raw.id ?? raw.modelId ?? "").trim();
    if (!id || !id.includes("/")) continue;
    const tag = `hf.co/${id}:Q4_K_M`;
    if (!OLLAMA_TAG.test(tag)) continue;

    const segments = id.split("/");
    const author = (raw.author ?? segments[0] ?? "").trim();
    const shortName = (segments.slice(1).join("/") || id).replace(/-(GGUF|gguf)$/i, "");
    const tags = raw.tags ?? [];
    const paramsB = parseParameterCountB(id);
    const sizeBytesEstimate = estimateSizeBytesFromParams(paramsB);
    const modalityTags = extractModalityTags(id, tags, raw.pipeline_tag);

    models.push({
      id: `hf:${id}`,
      tag,
      name: shortName,
      author,
      downloadsMonthly: Math.max(0, Math.floor(raw.downloads ?? 0)),
      likes: Math.max(0, Math.floor(raw.likes ?? 0)),
      ...(paramsB !== undefined ? { parameterLabel: `${paramsB}B` } : {}),
      ...(sizeBytesEstimate !== undefined ? { sizeBytesEstimate } : {}),
      modalityTags: [...modalityTags],
      source: "huggingface",
      url: `https://huggingface.co/${id}`,
    });
  }
  return models;
}

export function parseOllamaPopularModels(rawHtml: string): ReadonlyArray<PopularTrendingModel> {
  if (!rawHtml.trim()) return [];
  const seen = new Set<string>();
  const models: Array<PopularTrendingModel> = [];
  const linkRegex = /href="\/library\/([a-z0-9][a-z0-9._-]{0,60})"/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(rawHtml)) !== null && models.length < 8) {
    const slug = match[1]?.trim();
    if (!slug || seen.has(slug) || !OLLAMA_TAG.test(slug)) continue;
    seen.add(slug);
    models.push({
      id: `ollama:${slug}`,
      tag: slug,
      name: slug,
      author: "ollama",
      downloadsMonthly: 0,
      likes: 0,
      modalityTags: [...extractModalityTags(slug, [], null)],
      source: "ollama",
      url: `https://ollama.com/library/${slug}`,
    });
  }
  return models;
}

const UNCENSORED_TRENDING_PATTERN = /\b(?:abliterat(?:ed|ion)?|uncensored|heretic|dolphin)\b/i;

export function isUncensoredTrendingModel(
  model: Pick<PopularTrendingModel, "id" | "tag" | "name">,
): boolean {
  return (
    UNCENSORED_TRENDING_PATTERN.test(model.name) ||
    UNCENSORED_TRENDING_PATTERN.test(model.tag) ||
    UNCENSORED_TRENDING_PATTERN.test(model.id)
  );
}

export function filterTrendingModels(
  models: ReadonlyArray<PopularTrendingModel>,
  input?: Pick<LocalModelsTrendingInput, "task" | "includeUncensored">,
): ReadonlyArray<PopularTrendingModel> {
  return models.filter((model) => {
    if (input?.includeUncensored !== true && isUncensoredTrendingModel(model)) {
      return false;
    }
    if (input?.task !== undefined && input.task !== "all") {
      return trendingMatchesUseCase(model, input.task);
    }
    return true;
  });
}

export function applyHardwareToTrendingModels(
  models: ReadonlyArray<PopularTrendingModel>,
  hardware: LocalModelsHardware | null | undefined,
): ReadonlyArray<PopularTrendingModel> {
  if (!hardware) return models;
  return models.map((model) => {
    const sizeBytes = model.sizeBytesEstimate;
    const paramsB = model.parameterLabel
      ? parseParameterCountB(`-${model.parameterLabel}`)
      : undefined;
    if (sizeBytes === undefined) {
      return model;
    }
    const fit = rateFit(sizeBytes, hardware);
    const est = estimateTokensPerSecond(
      {
        downloadBytes: sizeBytes,
        ...(paramsB !== undefined ? { activeParamsB: paramsB, totalParamsB: paramsB } : {}),
      },
      hardware,
    );
    return {
      ...model,
      fit,
      estimatedTokPerSec: est === null ? null : { min: est.minTokPerSec, max: est.maxTokPerSec },
    };
  });
}

export interface FetchTrendingOptions {
  readonly enabled: boolean;
  readonly hardware?: LocalModelsHardware | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowIso?: () => string;
  readonly huggingFaceUrl?: string;
  readonly ollamaUrl?: string;
  readonly signal?: AbortSignal;
}

export async function fetchPublicTrendingModels(
  options: FetchTrendingOptions,
): Promise<LocalModelsTrendingResult> {
  if (!options.enabled) {
    return {
      enabled: false,
      fetchedAt: null,
      models: [],
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const hfUrl = options.huggingFaceUrl ?? HUGGINGFACE_TRENDING_GGUF_URL;
  const ollamaUrl = options.ollamaUrl ?? OLLAMA_LIBRARY_POPULAR_URL;

  const [hfRes, ollamaRes] = await Promise.all([
    fetchAllowlistedText(hfUrl, "application/json", fetchImpl, options.signal),
    fetchAllowlistedText(ollamaUrl, "text/html", fetchImpl, options.signal),
  ]);

  const hfModels = hfRes.ok ? parseHuggingFaceTrendingModels(hfRes.text) : [];
  const ollamaModels = ollamaRes.ok ? parseOllamaPopularModels(ollamaRes.text) : [];

  const combined: Array<PopularTrendingModel> = [];
  const seenTags = new Set<string>();
  for (const model of [...hfModels, ...ollamaModels]) {
    if (seenTags.has(model.tag)) continue;
    seenTags.add(model.tag);
    combined.push(model);
  }

  const graded = applyHardwareToTrendingModels(combined, options.hardware);
  const fetchedAt = options.nowIso?.() ?? DateTime.formatIso(DateTime.nowUnsafe());

  if (graded.length === 0 && !hfRes.ok && !ollamaRes.ok) {
    return {
      enabled: true,
      fetchedAt,
      models: [],
      error: hfRes.error,
    };
  }

  return {
    enabled: true,
    fetchedAt,
    models: [...graded],
  };
}

export class TrendingCatalog extends Context.Service<
  TrendingCatalog,
  {
    readonly getTrending: (
      input: LocalModelsTrendingInput,
      hardware?: LocalModelsHardware | null,
    ) => Effect.Effect<LocalModelsTrendingResult>;
    readonly isCachedTrendingTag: (tag: string) => Effect.Effect<boolean>;
  }
>()("@alstead/server/localModels/trendingCatalog") {}

export interface TrendingCatalogOptions {
  readonly fetchImpl?: typeof fetch;
  readonly nowIso?: () => string;
  readonly cacheTtlMs?: number;
  readonly huggingFaceUrl?: string;
  readonly ollamaUrl?: string;
}

export const makeWith = (options: TrendingCatalogOptions = {}) =>
  Effect.gen(function* () {
    const settingsOption = yield* Effect.serviceOption(Settings.ServerSettingsService);
    const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? TRENDING_CACHE_TTL_MS);
    const nowIso = options.nowIso ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));
    const cacheRef = yield* Ref.make<{
      readonly result: LocalModelsTrendingResult;
      readonly expiresAtMs: number;
    } | null>(null);

    const isTrendingEnabled = Effect.gen(function* () {
      if (Option.isNone(settingsOption)) return true;
      const settings = yield* settingsOption.value.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      return settings?.localModelsTrendingEnabled ?? true;
    });

    const getTrending = (
      input: LocalModelsTrendingInput,
      hardware?: LocalModelsHardware | null,
    ): Effect.Effect<LocalModelsTrendingResult> =>
      Effect.gen(function* () {
        const enabled = yield* isTrendingEnabled;
        if (!enabled) {
          yield* Ref.set(cacheRef, null);
          return {
            enabled: false,
            fetchedAt: null,
            models: [],
          };
        }

        const now = yield* Clock.currentTimeMillis;
        if (input.forceRefresh !== true && cacheTtlMs > 0) {
          const cached = yield* Ref.get(cacheRef);
          if (cached !== null && now < cached.expiresAtMs) {
            return {
              ...cached.result,
              models: [
                ...filterTrendingModels(
                  applyHardwareToTrendingModels(cached.result.models, hardware),
                  input,
                ),
              ],
            };
          }
        }

        const fetched = yield* Effect.promise((signal) =>
          fetchPublicTrendingModels({
            enabled: true,
            ...(hardware !== undefined ? { hardware } : {}),
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
            nowIso,
            ...(options.huggingFaceUrl !== undefined
              ? { huggingFaceUrl: options.huggingFaceUrl }
              : {}),
            ...(options.ollamaUrl !== undefined ? { ollamaUrl: options.ollamaUrl } : {}),
            signal,
          }),
        );

        if (fetched.error === undefined && cacheTtlMs > 0) {
          yield* Ref.set(cacheRef, {
            result: fetched,
            expiresAtMs: now + cacheTtlMs,
          });
        }
        return {
          ...fetched,
          models: [...filterTrendingModels(fetched.models, input)],
        };
      });

    const isCachedTrendingTag = (tag: string): Effect.Effect<boolean> =>
      Ref.get(cacheRef).pipe(
        Effect.map((cached) =>
          cached !== null ? cached.result.models.some((m) => m.tag === tag) : false,
        ),
      );

    return TrendingCatalog.of({ getTrending, isCachedTrendingTag });
  });

export const layer = Layer.effect(TrendingCatalog, makeWith());
