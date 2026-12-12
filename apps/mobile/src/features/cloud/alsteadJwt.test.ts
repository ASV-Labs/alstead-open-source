import { describe, expect, it, vi } from "vite-plus/test";

import { decodeBase64UrlToUtf8, decodeJwtPayload } from "./alsteadJwt";

function toUnpaddedBase64Url(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeJwt(payloadObj: unknown): { readonly token: string; readonly payloadSegment: string } {
  const header = toUnpaddedBase64Url(JSON.stringify({ alg: "ES256", typ: "JWT" }));
  const payloadSegment = toUnpaddedBase64Url(JSON.stringify(payloadObj));
  const signature = toUnpaddedBase64Url("sig-bytes");
  return {
    token: `${header}.${payloadSegment}.${signature}`,
    payloadSegment,
  };
}

describe("BUG-006: alsteadJwt base64url padding & UTF-8 decoding", () => {
  it("decodes unpadded JWT payloads across all valid mod-4 lengths (0, 2, 3)", () => {
    const seenRemainders = new Set<number>();

    // Craft payloads whose unpadded base64url lengths hit mod 4 === 0, 2, and 3.
    const candidates = [
      { sub: "user_1", iss: "https://alstead.example", aud: "connect" },
      { sub: "user_12", iss: "https://alstead.example", aud: "connect" },
      { sub: "user_123", iss: "https://alstead.example", aud: "connect" },
      { sub: "user_1234", iss: "https://alstead.example", aud: "connect" },
    ];

    // Simulate a strict Hermes-style atob that throws if `=` padding is missing.
    const realAtob = globalThis.atob;
    const strictAtob = vi.spyOn(globalThis, "atob").mockImplementation((input: string) => {
      if (input.length % 4 !== 0) {
        throw new Error("InvalidCharacterError: base64 string must be padded to a multiple of 4");
      }
      return realAtob(input);
    });

    try {
      for (const expected of candidates) {
        const { token, payloadSegment } = makeJwt(expected);
        seenRemainders.add(payloadSegment.length % 4);
        expect(decodeJwtPayload(token)).toEqual(expected);
      }
    } finally {
      strictAtob.mockRestore();
    }

    expect(seenRemainders).toEqual(new Set([0, 2, 3]));
  });

  it("decodes UTF-8 multi-byte characters and base64url '-' / '_' characters accurately", () => {
    // Byte sequences with 0xfb/0xff (UTF-8 multi-byte & characters that encode to '-' and '_')
    const expected = {
      sub: "user_café_日本語_🚀",
      iss: "https://alstead.example",
      aud: "connect",
      note: ">>>???~~~",
    };
    const { token, payloadSegment } = makeJwt(expected);
    // Ensure base64url alphabet characters actually appear in the encoded segment.
    expect(payloadSegment).toMatch(/[-_]/);
    expect(decodeJwtPayload(token)).toEqual(expected);
  });

  it("rejects malformed base64url segments, mod-4===1 lengths, and non-object JWTs", () => {
    // mod 4 === 1 is impossible in valid base64url
    expect(() => decodeBase64UrlToUtf8("abcde")).toThrow("Invalid Alstead response");
    // Empty or invalid characters
    expect(() => decodeBase64UrlToUtf8("")).toThrow("Invalid Alstead response");
    expect(() => decodeBase64UrlToUtf8("abc$def")).toThrow("Invalid Alstead response");
    // Misaligned explicit padding
    expect(() => decodeBase64UrlToUtf8("abc==")).toThrow("Invalid Alstead response");
    // Missing signature / non-3-part JWT
    expect(() => decodeJwtPayload("header.payload")).toThrow("Invalid Alstead response");
    expect(() => decodeJwtPayload("header.payload.")).toThrow("Invalid Alstead response");
    // Non-object JSON payload (e.g. array)
    const arrayJwt = makeJwt(["not", "claims"]).token;
    expect(() => decodeJwtPayload(arrayJwt)).toThrow("Invalid Alstead response");
  });
});
