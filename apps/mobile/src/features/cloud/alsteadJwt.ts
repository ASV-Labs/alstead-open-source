/**
 * Decodes a base64url-encoded JWT segment into a UTF-8 string.
 *
 * RFC 7515 / RFC 4648 Section 5 omits trailing `=` padding on JWT segments,
 * which causes strict `atob` implementations (including Hermes) to throw when
 * `segment.length % 4` is 2 or 3. This helper normalizes base64url characters,
 * restores `=` padding with `padEnd`, rejects invalid lengths (`mod 4 === 1`),
 * and decodes the resulting bytes as UTF-8.
 */
export function decodeBase64UrlToUtf8(segment: string): string {
  if (!segment || !/^[A-Za-z0-9_-]+={0,2}$/.test(segment)) {
    throw new Error("Invalid Alstead response");
  }
  if (segment.includes("=") && segment.length % 4 !== 0) {
    throw new Error("Invalid Alstead response");
  }

  const unpadded = segment.replace(/=+$/, "");
  const remainder = unpadded.length % 4;
  if (remainder === 1) {
    throw new Error("Invalid Alstead response");
  }

  const padded =
    remainder === 0 ? unpadded : unpadded.padEnd(unpadded.length + (4 - remainder), "=");
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }

  // Fallback UTF-8 decoding for JS runtimes without TextDecoder.
  let percentEncoded = "";
  for (let i = 0; i < bytes.length; i += 1) {
    percentEncoded += `%${bytes[i]!.toString(16).padStart(2, "0")}`;
  }
  return decodeURIComponent(percentEncoded);
}

/**
 * Decodes and JSON-parses the payload claims object of a compact JWS/JWT.
 */
export function decodeJwtPayload<T extends Record<string, unknown> = Record<string, unknown>>(
  token: string,
): T {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Invalid Alstead response");
  }
  const parsed: unknown = JSON.parse(decodeBase64UrlToUtf8(parts[1]));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid Alstead response");
  }
  return parsed as T;
}
