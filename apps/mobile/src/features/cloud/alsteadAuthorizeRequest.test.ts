/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";

// expo-auth-session's own imports resolve from its package, not from this app.
const expoModulesCore = await vi.hoisted(async () => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  const NodeModule = await import("node:module");
  const NodeFs = await import("node:fs");
  const fromAuthSession = NodeModule.createRequire(
    NodeFs.realpathSync(
      new URL("../../../node_modules/expo-auth-session/package.json", import.meta.url),
    ),
  );
  return fromAuthSession.resolve("expo-modules-core");
});

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  CryptoEncoding: { BASE64: "base64", HEX: "hex" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  getRandomValues: <T extends Uint8Array>(array: T) => {
    array.set(NodeCrypto.randomBytes(array.length));
    return array;
  },
  digestStringAsync: (_algorithm: string, data: string, options: { encoding: "base64" | "hex" }) =>
    Promise.resolve(NodeCrypto.createHash("sha256").update(data).digest(options.encoding)),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: () => Promise.reject(new Error("no browser in tests")),
  dismissAuthSession: () => {},
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios", select: (value: object) => value } }));
vi.mock(expoModulesCore, () => ({
  CodedError: class CodedError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
  Platform: { OS: "ios" },
}));
vi.mock("expo-linking", () => ({ createURL: (path: string) => `alstead://${path}` }));
vi.mock("expo-constants", () => ({
  default: { expoConfig: {}, executionEnvironment: "standalone" },
  ExecutionEnvironment: { Bare: "bare", Standalone: "standalone", StoreClient: "storeClient" },
}));

import { alsteadAuthorizationEndpoint, createAlsteadAuthRequest } from "./alsteadAuthorizeRequest";

/** connectHttp.ts on the Alstead side: `state: z.string().min(16).max(512)`. */
const ALSTEAD_STATE = /^[A-Za-z0-9_-]{16,512}$/;

describe("Alstead authorize request", () => {
  it("sends a state Alstead accepts, with PKCE S256, the client ID and the redirect URI", async () => {
    const request = createAlsteadAuthRequest({
      clientId: "workshop-mobile",
      redirectUri: "alstead://auth/callback",
    });
    const url = new URL(
      await request.makeAuthUrlAsync({
        authorizationEndpoint: alsteadAuthorizationEndpoint("https://alstead.example.test"),
      }),
    );
    expect(url.origin + url.pathname).toBe("https://alstead.example.test/connect/authorize");
    const params = url.searchParams;
    const state = params.get("state") ?? "";
    expect(state).toMatch(ALSTEAD_STATE);
    // 32 bytes, base64url without padding.
    expect(state).toHaveLength(43);
    expect(Buffer.from(state, "base64url")).toHaveLength(32);
    expect(params.get("client_id")).toBe("workshop-mobile");
    expect(params.get("redirect_uri")).toBe("alstead://auth/callback");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("code_challenge_method")).toBe("S256");
    const challenge = params.get("code_challenge") ?? "";
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(
      NodeCrypto.createHash("sha256").update(request.codeVerifier!).digest("base64url"),
    );
  });

  it("uses a new state for every sign-in", () => {
    const config = { clientId: "workshop-mobile", redirectUri: "alstead://auth/callback" };
    expect(createAlsteadAuthRequest(config).state).not.toBe(createAlsteadAuthRequest(config).state);
  });
});
