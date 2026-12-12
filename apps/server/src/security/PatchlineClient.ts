// @effect-diagnostics globalDate:off
import type { PatchlineHardeningCheck, PatchlineIndexDocument } from "@t3tools/shared/securityScan";

const DEFAULT_PATCHLINE_DATA_BASE_URL =
  "https://raw.githubusercontent.com/ASV-Labs/patchline-data/main";
const CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4500;

export interface PatchlineFeedSnapshot {
  readonly source: "live" | "cached" | "offline";
  readonly index: PatchlineIndexDocument;
  readonly hardening: readonly PatchlineHardeningCheck[];
  readonly generatedAt: string | null;
  readonly error: string | null;
}

interface CacheEntry {
  readonly fetchedAt: number;
  readonly index: PatchlineIndexDocument;
  readonly hardening: readonly PatchlineHardeningCheck[];
}

export class PatchlineClient {
  private cache: CacheEntry | null = null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: { readonly baseUrl?: string; readonly fetchImpl?: typeof fetch }) {
    this.baseUrl = (
      options?.baseUrl ??
      process.env.ALSTEAD_PATCHLINE_DATA_BASE_URL ??
      DEFAULT_PATCHLINE_DATA_BASE_URL
    ).replace(/\/+$/, "");
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  async fetchFeed(): Promise<PatchlineFeedSnapshot> {
    const now = Date.now();
    if (this.cache && now - this.cache.fetchedAt < CACHE_TTL_MS) {
      return {
        source: "cached",
        index: this.cache.index,
        hardening: this.cache.hardening,
        generatedAt: this.cache.index.generated_at ?? null,
        error: null,
      };
    }

    try {
      const [indexRes, hardeningRes] = await Promise.all([
        this.fetchJson<PatchlineIndexDocument>(`${this.baseUrl}/index.json`),
        this.fetchJson<PatchlineHardeningCheck[]>(`${this.baseUrl}/hardening.json`).catch(
          () => [] as PatchlineHardeningCheck[],
        ),
      ]);

      const normalizedIndex: PatchlineIndexDocument = {
        ...(typeof indexRes?.generated_at === "string"
          ? { generated_at: indexRes.generated_at }
          : {}),
        ...(typeof indexRes?.count === "number" ? { count: indexRes.count } : {}),
        advisories: Array.isArray(indexRes?.advisories) ? indexRes.advisories : [],
      };
      const normalizedHardening = Array.isArray(hardeningRes) ? hardeningRes : [];

      this.cache = {
        fetchedAt: now,
        index: normalizedIndex,
        hardening: normalizedHardening,
      };

      return {
        source: "live",
        index: normalizedIndex,
        hardening: normalizedHardening,
        generatedAt: normalizedIndex.generated_at ?? null,
        error: null,
      };
    } catch (error) {
      if (this.cache) {
        return {
          source: "cached",
          index: this.cache.index,
          hardening: this.cache.hardening,
          generatedAt: this.cache.index.generated_at ?? null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        source: "offline",
        index: { advisories: [] },
        hardening: [],
        generatedAt: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Patchline feed HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
}
