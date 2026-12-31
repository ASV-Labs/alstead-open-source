import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MCP_EXEMPT_PATHS,
  externalAgentAccessBadgeVariant,
  filterExternalAgentSessions,
  formatExternalAgentAccessLabel,
  formatReachabilityRequestError,
  resolveEffectiveExternalAgentEndpoint,
  resolveReachabilityTestOrigin,
  validateExternalAgentPublicOriginInput,
} from "./ExternalAgentSystemsSection.logic";

describe("ExternalAgentSystemsSection.logic", () => {
  it("prioritizes saved externalAgentPublicOrigin over advertised HTTPS and local fallback", () => {
    expect(
      resolveEffectiveExternalAgentEndpoint({
        savedPublicOrigin: "https://Workshop.Example.COM/",
        advertisedHttpsBaseUrl: "https://host.ts.net",
        fallbackBaseUrl: "http://127.0.0.1:3773",
      }),
    ).toEqual({
      mcpUrl: "https://workshop.example.com/mcp",
      source: "saved-origin",
      httpsOrigin: "https://workshop.example.com",
    });

    expect(
      resolveEffectiveExternalAgentEndpoint({
        savedPublicOrigin: null,
        advertisedHttpsBaseUrl: "https://host.ts.net",
        fallbackBaseUrl: "http://127.0.0.1:3773",
      }),
    ).toEqual({
      mcpUrl: "https://host.ts.net/mcp",
      source: "advertised-https",
      httpsOrigin: "https://host.ts.net",
    });

    expect(
      resolveEffectiveExternalAgentEndpoint({
        savedPublicOrigin: null,
        advertisedHttpsBaseUrl: null,
        fallbackBaseUrl: "http://127.0.0.1:3773",
      }),
    ).toEqual({
      mcpUrl: "http://127.0.0.1:3773/mcp",
      source: "local",
      httpsOrigin: null,
    });
  });

  it("validates public HTTPS origin drafts before saving", () => {
    expect(validateExternalAgentPublicOriginInput("")).toEqual({
      valid: true,
      normalized: null,
    });
    expect(validateExternalAgentPublicOriginInput("   ")).toEqual({
      valid: true,
      normalized: null,
    });
    expect(
      validateExternalAgentPublicOriginInput("  https://Workshop.Example.COM:8443/  "),
    ).toEqual({
      valid: true,
      normalized: "https://workshop.example.com:8443",
    });

    expect(validateExternalAgentPublicOriginInput("http://workshop.example.com").valid).toBe(false);
    expect(validateExternalAgentPublicOriginInput("https://workshop.example.com/mcp").valid).toBe(
      false,
    );
    expect(
      validateExternalAgentPublicOriginInput("https://user:pass@workshop.example.com").valid,
    ).toBe(false);
  });

  it("resolves the origin to probe for reachability checks", () => {
    expect(
      resolveReachabilityTestOrigin({
        draftOrigin: null,
        savedPublicOrigin: "https://saved.example.com",
        advertisedHttpsOrigin: "https://advertised.example.com",
      }),
    ).toBe("https://saved.example.com");

    expect(
      resolveReachabilityTestOrigin({
        draftOrigin: "https://Draft.Example.COM/",
        savedPublicOrigin: "https://saved.example.com",
        advertisedHttpsOrigin: "https://advertised.example.com",
      }),
    ).toBe("https://draft.example.com");

    expect(
      resolveReachabilityTestOrigin({
        draftOrigin: "http://invalid.example.com",
        savedPublicOrigin: "https://saved.example.com",
        advertisedHttpsOrigin: "https://advertised.example.com",
      }),
    ).toBeNull();

    expect(
      resolveReachabilityTestOrigin({
        draftOrigin: "",
        savedPublicOrigin: "https://saved.example.com",
        advertisedHttpsOrigin: "https://advertised.example.com",
      }),
    ).toBe("https://advertised.example.com");
  });

  it("filters sessions strictly to subject === mcp-client", () => {
    const filtered = filterExternalAgentSessions([
      { sessionId: "s1", subject: "browser", label: "Chrome" },
      { sessionId: "s2", subject: "mcp-client", label: "Grokbot" },
      { sessionId: "s3", subject: "desktop", label: "Workshop" },
      { sessionId: "s4", subject: "mcp-client", label: "Dot" },
    ]);
    expect(filtered.map((entry) => entry.sessionId)).toEqual(["s2", "s4"]);
  });

  it("maps granted MCP scopes to human-readable access labels and badge variants", () => {
    expect(formatExternalAgentAccessLabel(["orchestration:read"])).toBe("Read only");
    expect(formatExternalAgentAccessLabel(["orchestration:read", "orchestration:operate"])).toBe(
      "Read + Run",
    );
    expect(
      formatExternalAgentAccessLabel([
        "orchestration:read",
        "orchestration:operate",
        "settings:write",
        "source-control:write",
      ]),
    ).toBe("Full access");

    expect(externalAgentAccessBadgeVariant("Read only")).toBe("secondary");
    expect(externalAgentAccessBadgeVariant("Read + Run")).toBe("info");
    expect(externalAgentAccessBadgeVariant("Full access")).toBe("warning");
  });

  it("lists explicit RFC 9728 and RFC 8414 paths for single-segment reverse proxies", () => {
    expect(DEFAULT_MCP_EXEMPT_PATHS).toEqual([
      "/mcp",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/oauth/mcp/*",
    ]);
  });

  it("unwraps nested cause messages from reachability request errors", () => {
    const inner = new Error("Origin points to a private address.");
    const wrapped = Object.assign(new Error("Primary environment request failed"), {
      cause: inner,
    });
    expect(formatReachabilityRequestError(wrapped)).toBe("Origin points to a private address.");
    expect(formatReachabilityRequestError(new Error("Network offline"))).toBe("Network offline");
    expect(formatReachabilityRequestError("unexpected")).toBe(
      "Could not test reachability for that origin.",
    );
  });
});
