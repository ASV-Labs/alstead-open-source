import { describe, expect, it } from "@effect/vitest";
import { modelBudgetBytes } from "@alstead/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as Settings from "../serverSettings.ts";
import * as TrendingCatalog from "./trendingCatalog.ts";

const GiB = 2 ** 30;
const mac64 = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M4 Max",
  cpuCount: 16,
  totalMemoryBytes: 64 * GiB,
  unifiedMemory: true,
  gpuName: "Apple M4 Max",
  gpuMemoryBytes: null,
  freeDiskBytes: 500 * GiB,
  modelBudgetBytes: modelBudgetBytes({
    totalMemoryBytes: 64 * GiB,
    unifiedMemory: true,
    gpuMemoryBytes: null,
  }),
};

describe("trendingCatalog", () => {
  it("enforces strict HTTPS allowlist for huggingface.co and ollama.com only", () => {
    expect(TrendingCatalog.isAllowedTrendingUrl("https://huggingface.co/api/models")).toBe(true);
    expect(TrendingCatalog.isAllowedTrendingUrl("https://ollama.com/library?sort=popular")).toBe(
      true,
    );
    expect(TrendingCatalog.isAllowedTrendingUrl("http://huggingface.co/api/models")).toBe(false);
    expect(TrendingCatalog.isAllowedTrendingUrl("https://evil.example.com/api/models")).toBe(false);
    expect(
      TrendingCatalog.isAllowedTrendingUrl("https://user:pass@huggingface.co/api/models"),
    ).toBe(false);
    expect(TrendingCatalog.isAllowedTrendingUrl("https://169.254.169.254/latest")).toBe(false);
  });

  it.effect(
    "sends zero outbound requests when ServerSettings.localModelsTrendingEnabled is false",
    () => {
      const fetchSpy = vi.fn();
      return Effect.gen(function* () {
        const svc = yield* TrendingCatalog.TrendingCatalog;
        const result = yield* svc.getTrending({}, mac64);
        expect(result.enabled).toBe(false);
        expect(result.fetchedAt).toBeNull();
        expect(result.models).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();
      }).pipe(
        Effect.provide(
          Layer.effect(
            TrendingCatalog.TrendingCatalog,
            TrendingCatalog.makeWith({ fetchImpl: fetchSpy as unknown as typeof fetch }),
          ).pipe(Layer.provide(Settings.layerTest({ localModelsTrendingEnabled: false }))),
        ),
      );
    },
  );

  it.effect(
    "fetches public trending models with redirect: error, credentials: omit, zero PII, and maps fit + tok/s",
    () => {
      const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
      const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, ...(init !== undefined ? { init } : {}) });
        if (url.startsWith("https://huggingface.co/")) {
          return new Response(
            JSON.stringify([
              {
                id: "huihui-ai/Huihui-Qwen4-35B-A3B-abliterated-GGUF",
                author: "huihui-ai",
                downloads: 48200,
                likes: 610,
                tags: ["gguf", "abliterated"],
                pipeline_tag: "text-generation",
              },
              {
                id: "bartowski/Qwen3.5-9B-GGUF",
                author: "bartowski",
                downloads: 91000,
                likes: 420,
                tags: ["gguf"],
                pipeline_tag: "image-text-to-text",
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response('<a href="/library/qwen4">qwen4</a>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      });

      return Effect.gen(function* () {
        const svc = yield* TrendingCatalog.TrendingCatalog;
        const defaultResult = yield* svc.getTrending({}, mac64);
        expect(defaultResult.enabled).toBe(true);
        expect(defaultResult.error).toBeUndefined();
        // Default trending hides uncensored/abliterated community models outside Show (4) opt-in.
        expect(defaultResult.models.length).toBe(2);
        expect(defaultResult.models.find((m) => m.author === "huihui-ai")).toBeUndefined();

        const optInResult = yield* svc.getTrending({ includeUncensored: true }, mac64);
        expect(optInResult.models.length).toBe(3);

        const hfAbliterated = optInResult.models.find((m) => m.author === "huihui-ai");
        expect(hfAbliterated).toBeDefined();
        expect(hfAbliterated?.fit).toBe("fits");
        expect(hfAbliterated?.estimatedTokPerSec).not.toBeNull();
        expect(hfAbliterated?.modalityTags).toContain("abliterated");

        const cached = yield* svc.isCachedTrendingTag(hfAbliterated!.tag);
        expect(cached).toBe(true);

        expect(calls).toHaveLength(2);
        for (const call of calls) {
          expect(call.init?.redirect).toBe("error");
          expect(call.init?.credentials).toBe("omit");
          const headers = call.init?.headers as Record<string, string>;
          expect(headers.cookie).toBeUndefined();
          expect(headers.authorization).toBeUndefined();
        }
      }).pipe(
        Effect.provide(
          Layer.effect(
            TrendingCatalog.TrendingCatalog,
            TrendingCatalog.makeWith({
              fetchImpl: fakeFetch as unknown as typeof fetch,
              nowIso: () => "2026-12-30T12:00:00.000Z",
            }),
          ).pipe(Layer.provide(Settings.layerTest({ localModelsTrendingEnabled: true }))),
        ),
      );
    },
  );

  it("rejects redirects and >512 KB responses safely without throwing", async () => {
    const oversizedBody = "x".repeat(TrendingCatalog.MAX_TRENDING_RESPONSE_BYTES + 1024);
    const fakeFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.startsWith("https://huggingface.co/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com" },
        });
      }
      return new Response(oversizedBody, { status: 200 });
    });

    const result = await TrendingCatalog.fetchPublicTrendingModels({
      enabled: true,
      hardware: mac64,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      nowIso: () => "2026-12-30T12:00:00.000Z",
    });

    expect(result.enabled).toBe(true);
    expect(result.models).toEqual([]);
    expect(result.error).toContain("redirect");
  });

  it("rejects subdomain-spoofed URLs and explicitly reports 512 KB cap on oversized responses", async () => {
    expect(
      TrendingCatalog.isAllowedTrendingUrl("https://huggingface.co.evil.example/api/models"),
    ).toBe(false);
    expect(TrendingCatalog.isAllowedTrendingUrl("https://api.huggingface.co/models")).toBe(false);
    expect(TrendingCatalog.isAllowedTrendingUrl("http://ollama.com/library")).toBe(false);

    const oversizedBody = "x".repeat(TrendingCatalog.MAX_TRENDING_RESPONSE_BYTES + 1024);
    const fakeFetch = vi.fn(async () => new Response(oversizedBody, { status: 200 }));

    const result = await TrendingCatalog.fetchPublicTrendingModels({
      enabled: true,
      hardware: mac64,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      nowIso: () => "2026-12-30T12:00:00.000Z",
    });

    expect(result.enabled).toBe(true);
    expect(result.models).toEqual([]);
    expect(result.error).toContain("512 KB");
  });
});
