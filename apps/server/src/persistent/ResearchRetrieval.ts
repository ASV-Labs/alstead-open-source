/**
 * Provider-agnostic Research Retrieval & Web Fetching Engine for Persistent Mode.
 *
 * Features:
 * - Pluggable `ResearchRetrievalProvider` interface (`duckduckgo_html`, `searxng`, `mock`)
 * - Extension points for PDF extraction & browser-rendered content (`DocumentExtractor`)
 * - Strict SSRF protection (blocks loopback, RFC1918, link-local, non-HTTP(S) schemes)
 * - Independent retrieval cost tracking (`retrievalCostMicros`, separate from inference)
 * - Credibility tiering, publication date extraction, availability & paywall classification
 * - Full relevant passage extraction (bounded per source, well beyond 4 KiB excerpts)
 * - Mandatory `sanitizeUntrustedContent` before any text is stored or returned to models
 *
 * @module persistent/ResearchRetrieval
 */
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";

import type { PersistentSourceAvailability, PersistentSourceCredibility } from "@alstead/contracts";
import { sanitizeUntrustedContent } from "@alstead/shared/contentSanitizer";

export interface SearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly domain: string;
  readonly credibilityTier: PersistentSourceCredibility;
}

export interface SearchResponse {
  readonly query: string;
  readonly provider: string;
  readonly results: ReadonlyArray<SearchResultItem>;
  readonly retrievalCostMicros: number;
  readonly error?: string | undefined;
}

export interface ExtractedPassage {
  readonly sectionHeading: string | null;
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
  readonly relevanceScore: number;
  readonly injectionFlagged: boolean;
}

export interface FetchedWebDocument {
  readonly url: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly domain: string;
  readonly publishedAt: string | null;
  readonly httpStatus: number | null;
  readonly availability: PersistentSourceAvailability;
  readonly credibilityTier: PersistentSourceCredibility;
  readonly contentSha256: string | null;
  readonly contentBytes: number;
  readonly injectionFlagged: boolean;
  readonly retrievalCostMicros: number;
  readonly storedText: string | null;
  readonly passages: ReadonlyArray<ExtractedPassage>;
  readonly error?: string | undefined;
}

/** Extension point for PDF extraction or headless-browser rendering in future phases. */
export interface RetrievalContentExtractor {
  readonly supportsContentType: (contentType: string) => boolean;
  readonly extractText: (input: {
    readonly bytes: Uint8Array;
    readonly contentType: string;
    readonly url: string;
  }) => Promise<{ readonly title?: string; readonly text: string }>;
}

export interface ResearchRetrievalProvider {
  readonly name: string;
  readonly search: (input: {
    readonly query: string;
    readonly maxResults?: number;
    readonly signal?: AbortSignal;
  }) => Promise<SearchResponse>;
  readonly fetchDocument: (input: {
    readonly url: string;
    readonly relevanceTerms: ReadonlyArray<string>;
    readonly maxStoredBytes: number;
    readonly maxPassages: number;
    readonly signal?: AbortSignal;
  }) => Promise<FetchedWebDocument>;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) AlsteadWorkshopResearch/1.0 Safari/537.36";

const PAYWALL_MARKERS = [
  /subscribe\s+to\s+(?:read|continue|unlock)/i,
  /this\s+article\s+is\s+for\s+subscribers\s+only/i,
  /create\s+a\s+free\s+account\s+to\s+continue\s+reading/i,
  /sign\s+in\s+to\s+read\s+the\s+full\s+(?:article|report)/i,
];

const PRIMARY_DOMAIN_SUFFIXES = [".gov", ".edu", ".mil"];
const SECONDARY_DOMAIN_HINTS = [
  "g2.com",
  "capterra.com",
  "trustradius.com",
  "softwareadvice.com",
  "getapp.com",
  "sec.gov",
  "lni.wa.gov",
  "dol.wa.gov",
  "nfpa.org",
  "ashrae.org",
  "acca.org",
  "achrnews.com",
  "contractingbusiness.com",
  "reuters.com",
  "bloomberg.com",
  "techcrunch.com",
  "forbes.com",
];
const TERTIARY_DOMAIN_HINTS = [
  "reddit.com",
  "quora.com",
  "medium.com",
  "linkedin.com",
  "facebook.com",
  "youtube.com",
  "x.com",
  "twitter.com",
];

const AD_OR_TRACKING_URL_PATTERNS: ReadonlyArray<RegExp> = [
  /bing\.com\/aclick/i,
  /duckduckgo\.com\/y\.js/i,
  /googleadservices\.com/i,
  /doubleclick\.net/i,
  /adservice\.google\./i,
];

const NON_PRIMARY_SEARCH_DOMAINS = new Set([
  "bing.com",
  "google.com",
  "duckduckgo.com",
  "yahoo.com",
]);

export function classifyDomainCredibility(domain: string): PersistentSourceCredibility {
  const lower = domain.toLowerCase().replace(/^www\./, "");
  if (NON_PRIMARY_SEARCH_DOMAINS.has(lower)) return "unverified";
  if (PRIMARY_DOMAIN_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return "primary";
  if (SECONDARY_DOMAIN_HINTS.some((hint) => lower === hint || lower.endsWith(`.${hint}`))) {
    return "secondary";
  }
  if (TERTIARY_DOMAIN_HINTS.some((hint) => lower === hint || lower.endsWith(`.${hint}`))) {
    return "tertiary";
  }
  // Official vendor/company product & pricing pages are typically primary for their own pricing/features
  return "primary";
}

export function canonicalizeUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = "";
    // Strip tracking params while retaining semantic query parameters
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/^(?:utm_|fbclid|gclid|msclkid|ref|mc_cid|mc_eid)/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return raw.trim();
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateIp(address: string): boolean {
  const clean = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (NodeNet.isIPv4(clean)) return isPrivateIpv4(clean);
  if (NodeNet.isIPv6(clean)) {
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80:")) return true;
    if (clean.startsWith("::ffff:")) {
      return isPrivateIpv4(clean.slice("::ffff:".length));
    }
    return false;
  }
  return true;
}

/** SSRF guard: rejects non-HTTP(S) schemes, credentials, loopback, and private network targets. */
export async function validatePublicFetchUrl(
  rawUrl: string,
): Promise<
  { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string }
> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid URL syntax." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Disallowed URL protocol "${parsed.protocol}".` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Credentials in URL are not permitted." };
  }
  const host = parsed.hostname.toLowerCase();
  const cleanHost = host.replace(/^\[|\]$/g, "");
  if (
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    cleanHost.endsWith(".internal")
  ) {
    return { ok: false, reason: `Private or local host "${host}" is blocked for web research.` };
  }
  if (NodeNet.isIP(cleanHost)) {
    if (isPrivateIp(cleanHost)) {
      return { ok: false, reason: `Private IP address "${cleanHost}" is blocked.` };
    }
    return { ok: true, url: parsed };
  }
  try {
    const resolved = await NodeDnsPromises.lookup(host, { all: true });
    if (resolved.length === 0) {
      return { ok: false, reason: `DNS resolution returned no addresses for "${host}".` };
    }
    for (const entry of resolved) {
      if (isPrivateIp(entry.address)) {
        return {
          ok: false,
          reason: `Host "${host}" resolves to blocked private address "${entry.address}".`,
        };
      }
    }
    return { ok: true, url: parsed };
  } catch {
    return { ok: false, reason: `Could not resolve host "${host}" (network or DNS unavailable).` };
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

export function extractHtmlMetadataAndSections(html: string): {
  readonly title: string;
  readonly publishedAt: string | null;
  readonly plainText: string;
  readonly sections: ReadonlyArray<{ readonly heading: string | null; readonly text: string }>;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const ogTitleMatch =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html) ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html);
  const title = decodeHtmlEntities((ogTitleMatch?.[1] ?? titleMatch?.[1] ?? "").trim())
    .replace(/\s+/g, " ")
    .slice(0, 240);

  const pubMatch =
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|datePublished|publishdate|pubdate|date)["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    ) ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|datePublished|publishdate|pubdate|date)["']/i.exec(
      html,
    ) ??
    /"datePublished"\s*:\s*"([^"]+)"/i.exec(html) ??
    /<time[^>]+datetime=["']([^"']+)["']/i.exec(html);
  const publishedAt = pubMatch?.[1]?.trim() ? pubMatch[1].trim().slice(0, 64) : null;

  // Strip scripts, styles, nav, footer, noscript, svg
  let body = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, "\n")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "\n")
    .replace(/<!--[\s\S]*?-->/g, "\n");

  // Preserve heading markers for section-aware passage extraction
  body = body
    .replace(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _lvl, inner) => {
      const clean = decodeHtmlEntities(String(inner).replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim();
      return clean ? `\n\n##HEADING## ${clean}\n` : "\n";
    })
    .replace(/<(?:p|div|li|tr|br|article|section|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|article|section|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(body);
  const rawLines = decoded
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => l.length > 0);

  const sections: Array<{ readonly heading: string | null; readonly text: string }> = [];
  let currentHeading: string | null = null;
  let currentLines: Array<string> = [];

  const flush = () => {
    const joined = currentLines.join("\n").trim();
    if (joined.length > 0) {
      sections.push({ heading: currentHeading, text: joined });
    }
    currentLines = [];
  };

  for (const line of rawLines) {
    if (line.startsWith("##HEADING## ")) {
      flush();
      currentHeading = line.slice("##HEADING## ".length).trim() || null;
    } else {
      currentLines.push(line);
    }
  }
  flush();

  const plainText = sections
    .map((s) => (s.heading ? `## ${s.heading}\n${s.text}` : s.text))
    .join("\n\n");

  return { title, publishedAt, plainText, sections };
}

/**
 * Extracts bounded, high-relevance evidence passages (well beyond 4 KiB total per source).
 * Preserves exact character offsets so evidence verification can match passages directly.
 */
export function extractRelevantPassages(input: {
  readonly sections: ReadonlyArray<{ readonly heading: string | null; readonly text: string }>;
  readonly relevanceTerms: ReadonlyArray<string>;
  readonly maxPassages: number;
  readonly maxCharsPerPassage?: number;
}): ReadonlyArray<ExtractedPassage> {
  const maxChars = input.maxCharsPerPassage ?? 2_400;
  const terms = input.relevanceTerms
    .flatMap((t) =>
      t
        .toLowerCase()
        .split(/[^a-z0-9$%]+/)
        .filter((w) => w.length >= 3),
    )
    .slice(0, 40);
  const uniqueTerms = [...new Set(terms)];

  const candidates: Array<ExtractedPassage> = [];
  let cursor = 0;

  for (const section of input.sections) {
    const chunks: Array<string> = [];
    if (section.text.length <= maxChars) {
      chunks.push(section.text);
    } else {
      for (let start = 0; start < section.text.length; start += maxChars - 200) {
        chunks.push(section.text.slice(start, start + maxChars));
      }
    }

    for (const rawChunk of chunks) {
      const charStart = cursor;
      const charEnd = cursor + rawChunk.length;
      cursor = charEnd + 2;

      const sanitized = sanitizeUntrustedContent(rawChunk);
      const lower = `${section.heading ?? ""} ${sanitized.sanitizedText}`.toLowerCase();
      let hits = 0;
      for (const term of uniqueTerms) {
        if (lower.includes(term)) hits += 1;
      }
      // Bonus for concrete pricing, dates, metrics, or customer reviews
      const concreteSignal =
        /(?:\$\d|\bpricing\b|\bper\s+(?:month|user|tech|seat)\b|\bcomplaint|\breview|\bwa\b|\bwashington\b|\bhvac\b|\bfire\b|\bnfpa\b|\binspection\b)/i.test(
          lower,
        )
          ? 0.25
          : 0;
      const termScore = uniqueTerms.length > 0 ? hits / Math.min(uniqueTerms.length, 8) : 0.5;
      const relevanceScore = Number(Math.min(1, termScore + concreteSignal).toFixed(3));

      candidates.push({
        sectionHeading: section.heading,
        text: sanitized.sanitizedText,
        charStart,
        charEnd,
        relevanceScore,
        injectionFlagged: sanitized.injectionFlagged,
      });
    }
  }

  return candidates
    .toSorted((a, b) => b.relevanceScore - a.relevanceScore || a.charStart - b.charStart)
    .slice(0, Math.max(1, input.maxPassages))
    .toSorted((a, b) => a.charStart - b.charStart);
}

/** Parses DuckDuckGo HTML search results (zero-cost, no API key required). */
export function parseDuckDuckGoHtmlResults(
  html: string,
  maxResults: number,
): ReadonlyArray<SearchResultItem> {
  const results: Array<SearchResultItem> = [];
  const seen = new Set<string>();
  const linkRe =
    /<a[^>]+class=["'][^"']*result__a[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div|span)[^>]+class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;

  const snippets: Array<string> = [];
  let sMatch: RegExpExecArray | null;
  while ((sMatch = snippetRe.exec(html)) !== null) {
    snippets.push(
      decodeHtmlEntities(sMatch[1]!.replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim(),
    );
  }

  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = linkRe.exec(html)) !== null && results.length < maxResults) {
    let rawHref = decodeHtmlEntities(match[1]!.trim());
    // Unwrap DuckDuckGo redirect URLs (`//duckduckgo.com/l/?uddg=...`)
    try {
      const fullHref = rawHref.startsWith("//") ? `https:${rawHref}` : rawHref;
      const parsedHref = new URL(fullHref, "https://html.duckduckgo.com");
      const uddg = parsedHref.searchParams.get("uddg");
      if (uddg) rawHref = uddg;
    } catch {
      // Keep rawHref if unparseable
    }

    // Filter out sponsored ad redirect links
    if (AD_OR_TRACKING_URL_PATTERNS.some((pattern) => pattern.test(rawHref))) {
      idx += 1;
      continue;
    }

    let domain = "";
    try {
      const parsed = new URL(rawHref);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      domain = parsed.hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      continue;
    }

    const canonical = canonicalizeUrl(rawHref);
    if (seen.has(canonical)) {
      idx += 1;
      continue;
    }
    seen.add(canonical);

    const rawTitle = decodeHtmlEntities(match[2]!.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    const rawSnippet = snippets[idx] ?? "";
    const safeTitle = sanitizeUntrustedContent(rawTitle).sanitizedText;
    const safeSnippet = sanitizeUntrustedContent(rawSnippet).sanitizedText;

    results.push({
      title: safeTitle || domain,
      url: rawHref,
      snippet: safeSnippet,
      domain,
      credibilityTier: classifyDomainCredibility(domain),
    });
    idx += 1;
  }

  return results;
}

export function createWebResearchRetrievalProvider(options: {
  readonly kind: "duckduckgo_html" | "searxng";
  readonly searxngEndpointUrl?: string | undefined;
  readonly extractors?: ReadonlyArray<RetrievalContentExtractor> | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
}): ResearchRetrievalProvider {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const search: ResearchRetrievalProvider["search"] = async ({ query, maxResults = 8, signal }) => {
    const trimmed = query.trim();
    if (!trimmed) {
      return { query: trimmed, provider: options.kind, results: [], retrievalCostMicros: 0 };
    }
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), 15_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      if (options.kind === "searxng") {
        const base = options.searxngEndpointUrl?.trim();
        if (!base) {
          return {
            query: trimmed,
            provider: "searxng",
            results: [],
            retrievalCostMicros: 0,
            error: "SearXNG retrieval endpoint URL is not configured.",
          };
        }
        const endpoint = new URL("/search", base);
        endpoint.searchParams.set("q", trimmed);
        endpoint.searchParams.set("format", "json");
        const res = await fetchFn(endpoint.toString(), {
          headers: { accept: "application/json", "user-agent": DEFAULT_USER_AGENT },
          signal: combinedSignal,
          redirect: "manual",
        });
        if (!res.ok) {
          return {
            query: trimmed,
            provider: "searxng",
            results: [],
            retrievalCostMicros: 0,
            error: `SearXNG search returned HTTP ${res.status}.`,
          };
        }
        const json = (await res.json()) as {
          readonly results?: ReadonlyArray<{
            readonly title?: string;
            readonly url?: string;
            readonly content?: string;
          }>;
        };
        const items: Array<SearchResultItem> = [];
        for (const row of (json.results ?? []).slice(0, maxResults)) {
          if (!row.url) continue;
          let domain = "";
          try {
            domain = new URL(row.url).hostname.toLowerCase().replace(/^www\./, "");
          } catch {
            continue;
          }
          items.push({
            title: sanitizeUntrustedContent(row.title ?? domain).sanitizedText,
            url: row.url,
            snippet: sanitizeUntrustedContent(row.content ?? "").sanitizedText,
            domain,
            credibilityTier: classifyDomainCredibility(domain),
          });
        }
        return {
          query: trimmed,
          provider: "searxng",
          results: items,
          retrievalCostMicros: 0,
        };
      }

      // Default zero-cost provider: DuckDuckGo HTML endpoint
      const ddgUrl = new URL("https://html.duckduckgo.com/html/");
      ddgUrl.searchParams.set("q", trimmed);
      const res = await fetchFn(ddgUrl.toString(), {
        method: "GET",
        headers: {
          "user-agent": DEFAULT_USER_AGENT,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
        },
        signal: combinedSignal,
      });
      if (!res.ok) {
        return {
          query: trimmed,
          provider: "duckduckgo_html",
          results: [],
          retrievalCostMicros: 0,
          error: `Search provider returned HTTP ${res.status}.`,
        };
      }
      const html = await res.text();
      return {
        query: trimmed,
        provider: "duckduckgo_html",
        results: parseDuckDuckGoHtmlResults(html, maxResults),
        retrievalCostMicros: 0,
      };
    } catch (error) {
      return {
        query: trimmed,
        provider: options.kind,
        results: [],
        retrievalCostMicros: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const fetchDocument: ResearchRetrievalProvider["fetchDocument"] = async ({
    url,
    relevanceTerms,
    maxStoredBytes,
    maxPassages,
    signal,
  }) => {
    const canonical = canonicalizeUrl(url);
    const validated = await validatePublicFetchUrl(url);
    if (!validated.ok) {
      return {
        url,
        canonicalUrl: canonical,
        title: url,
        domain: "blocked",
        publishedAt: null,
        httpStatus: null,
        availability: "restricted",
        credibilityTier: "unverified",
        contentSha256: null,
        contentBytes: 0,
        injectionFlagged: false,
        retrievalCostMicros: 0,
        storedText: null,
        passages: [],
        error: validated.reason,
      };
    }

    const domain = validated.url.hostname.toLowerCase().replace(/^www\./, "");
    const credibilityTier = classifyDomainCredibility(domain);
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), 18_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      // Bounded manual redirect loop: validate EVERY hop BEFORE issuing the HTTP request
      // to eliminate blind redirect-to-loopback / metadata SSRF.
      let currentUrl = validated.url.toString();
      let response: Response | null = null;
      const MAX_REDIRECTS = 5;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const res = await fetchFn(currentUrl, {
          method: "GET",
          headers: {
            "user-agent": DEFAULT_USER_AGENT,
            accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
          },
          signal: combinedSignal,
          redirect: "manual",
        });

        const isRedirect =
          res.status === 301 ||
          res.status === 302 ||
          res.status === 303 ||
          res.status === 307 ||
          res.status === 308;
        if (isRedirect) {
          const loc = res.headers.get("location");
          if (!loc || hop === MAX_REDIRECTS) {
            return {
              url,
              canonicalUrl: canonical,
              title: url,
              domain,
              publishedAt: null,
              httpStatus: res.status,
              availability: "restricted",
              credibilityTier,
              contentSha256: null,
              contentBytes: 0,
              injectionFlagged: false,
              retrievalCostMicros: 0,
              storedText: null,
              passages: [],
              error: loc ? "Too many HTTP redirects." : "Redirect missing Location header.",
            };
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(loc, currentUrl).toString();
          } catch {
            return {
              url,
              canonicalUrl: canonical,
              title: url,
              domain,
              publishedAt: null,
              httpStatus: res.status,
              availability: "restricted",
              credibilityTier,
              contentSha256: null,
              contentBytes: 0,
              injectionFlagged: false,
              retrievalCostMicros: 0,
              storedText: null,
              passages: [],
              error: `Invalid redirect target "${loc}".`,
            };
          }
          const hopValidated = await validatePublicFetchUrl(nextUrl);
          if (!hopValidated.ok) {
            return {
              url,
              canonicalUrl: canonical,
              title: url,
              domain,
              publishedAt: null,
              httpStatus: res.status,
              availability: "restricted",
              credibilityTier,
              contentSha256: null,
              contentBytes: 0,
              injectionFlagged: false,
              retrievalCostMicros: 0,
              storedText: null,
              passages: [],
              error: `Redirect target blocked: ${hopValidated.reason}`,
            };
          }
          currentUrl = hopValidated.url.toString();
          continue;
        }

        response = res;
        break;
      }

      if (!response) {
        return {
          url,
          canonicalUrl: canonical,
          title: url,
          domain,
          publishedAt: null,
          httpStatus: null,
          availability: "unavailable",
          credibilityTier,
          contentSha256: null,
          contentBytes: 0,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: "No HTTP response received.",
        };
      }

      const finalUrl = response.url || currentUrl;
      const finalValidated = await validatePublicFetchUrl(finalUrl);
      if (!finalValidated.ok) {
        return {
          url,
          canonicalUrl: canonical,
          title: url,
          domain,
          publishedAt: null,
          httpStatus: response.status,
          availability: "restricted",
          credibilityTier,
          contentSha256: null,
          contentBytes: 0,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: `Redirect target blocked: ${finalValidated.reason}`,
        };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          url: finalUrl,
          canonicalUrl: canonicalizeUrl(finalUrl),
          title: domain,
          domain,
          publishedAt: null,
          httpStatus: response.status,
          availability: "restricted",
          credibilityTier,
          contentSha256: null,
          contentBytes: 0,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: `Source access restricted (HTTP ${response.status}).`,
        };
      }
      if (response.status === 402) {
        return {
          url: finalUrl,
          canonicalUrl: canonicalizeUrl(finalUrl),
          title: domain,
          domain,
          publishedAt: null,
          httpStatus: response.status,
          availability: "paywalled",
          credibilityTier,
          contentSha256: null,
          contentBytes: 0,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: "Source is paywalled (HTTP 402).",
        };
      }
      if (!response.ok) {
        return {
          url: finalUrl,
          canonicalUrl: canonicalizeUrl(finalUrl),
          title: domain,
          domain,
          publishedAt: null,
          httpStatus: response.status,
          availability: "unavailable",
          credibilityTier,
          contentSha256: null,
          contentBytes: 0,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: `Source unavailable (HTTP ${response.status}).`,
        };
      }

      // Bounded read (up to 1.5 MiB raw response)
      const contentType = (response.headers.get("content-type") ?? "text/html").toLowerCase();
      const rawBuf = Buffer.from(await response.arrayBuffer());
      const boundedBuf = rawBuf.subarray(0, 1_500_000);
      const contentSha256 = NodeCrypto.createHash("sha256").update(boundedBuf).digest("hex");

      let title = domain;
      let publishedAt: string | null = null;
      let plainText = "";
      let sections: ReadonlyArray<{ readonly heading: string | null; readonly text: string }> = [];

      const customExtractor = options.extractors?.find((ext) =>
        ext.supportsContentType(contentType),
      );
      if (customExtractor) {
        const extracted = await customExtractor.extractText({
          bytes: boundedBuf,
          contentType,
          url: finalUrl,
        });
        title = extracted.title ?? domain;
        plainText = extracted.text;
        sections = [{ heading: null, text: plainText }];
      } else if (contentType.includes("html") || contentType.includes("xml")) {
        const parsed = extractHtmlMetadataAndSections(boundedBuf.toString("utf8"));
        title = parsed.title || domain;
        publishedAt = parsed.publishedAt;
        plainText = parsed.plainText;
        sections = parsed.sections;
      } else if (contentType.includes("text/") || contentType.includes("json")) {
        plainText = boundedBuf.toString("utf8");
        sections = [{ heading: null, text: plainText }];
      } else {
        return {
          url: finalUrl,
          canonicalUrl: canonicalizeUrl(finalUrl),
          title: domain,
          domain,
          publishedAt: null,
          httpStatus: response.status,
          availability: "unavailable",
          credibilityTier,
          contentSha256,
          contentBytes: boundedBuf.byteLength,
          injectionFlagged: false,
          retrievalCostMicros: 0,
          storedText: null,
          passages: [],
          error: `Unsupported content-type "${contentType}" (no extractor registered).`,
        };
      }

      const sanitizedFull = sanitizeUntrustedContent(plainText);
      const isPaywalled =
        sanitizedFull.sanitizedText.length < 1_800 &&
        PAYWALL_MARKERS.some((pattern) => pattern.test(sanitizedFull.sanitizedText));
      const passages = extractRelevantPassages({
        sections,
        relevanceTerms,
        maxPassages,
      });
      const storedText = sanitizedFull.sanitizedText.slice(0, Math.max(8_192, maxStoredBytes));

      return {
        url: finalUrl,
        canonicalUrl: canonicalizeUrl(finalUrl),
        title: sanitizeUntrustedContent(title).sanitizedText || domain,
        domain: finalValidated.url.hostname.toLowerCase().replace(/^www\./, ""),
        publishedAt,
        httpStatus: response.status,
        availability: isPaywalled ? "paywalled" : "available",
        credibilityTier,
        contentSha256,
        contentBytes: Buffer.byteLength(storedText, "utf8"),
        injectionFlagged:
          sanitizedFull.injectionFlagged || passages.some((p) => p.injectionFlagged),
        retrievalCostMicros: 0,
        storedText,
        passages,
      };
    } catch (error) {
      return {
        url,
        canonicalUrl: canonical,
        title: domain,
        domain,
        publishedAt: null,
        httpStatus: null,
        availability: "unavailable",
        credibilityTier,
        contentSha256: null,
        contentBytes: 0,
        injectionFlagged: false,
        retrievalCostMicros: 0,
        storedText: null,
        passages: [],
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  return { name: options.kind, search, fetchDocument };
}
