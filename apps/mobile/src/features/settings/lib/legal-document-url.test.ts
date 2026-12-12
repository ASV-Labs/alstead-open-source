import { afterEach, describe, expect, it, vi } from "vite-plus/test";

async function loadWithMarketingSite(value: string | undefined) {
  vi.resetModules();
  if (value === undefined) {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", "");
  } else {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", value);
  }
  return import("./legal-document-url");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isLegalDocumentUrl", () => {
  it.each([
    "https://legal.example/legal",
    "https://legal.example/legal/",
    "https://legal.example/privacy-policy?source=app",
    "https://legal.example/terms-of-service#updates",
    "https://legal.example/security-policy",
  ])("allows a configured legal document: %s", async (url) => {
    const { isLegalDocumentUrl } = await loadWithMarketingSite("https://legal.example");
    expect(isLegalDocumentUrl(url)).toBe(true);
  });

  it.each([
    "https://legal.example/download",
    "https://example.com/legal",
    "javascript:alert(1)",
    "not-a-url",
  ])("rejects a URL outside the legal-document allowlist: %s", async (url) => {
    const { isLegalDocumentUrl } = await loadWithMarketingSite("https://legal.example");
    expect(isLegalDocumentUrl(url)).toBe(false);
  });

  it("has no legal documents when no marketing site is configured", async () => {
    const { LEGAL_URL, ALLOWED_LEGAL_DOCUMENT_URLS, isLegalDocumentUrl } =
      await loadWithMarketingSite(undefined);
    expect(LEGAL_URL).toBeNull();
    expect(ALLOWED_LEGAL_DOCUMENT_URLS).toEqual([]);
    expect(isLegalDocumentUrl("https://legal.example/legal")).toBe(false);
  });
});
