import { AuthRequest, CodeChallengeMethod, ResponseType } from "expo-auth-session";
import * as Base64Url from "effect/encoding/Base64Url";
import * as ExpoCrypto from "expo-crypto";

/**
 * Alstead's `/connect/authorize` and its authorize-info call accept a `state` of 16 to 512
 * characters. expo-auth-session's default is 10, which Alstead refuses, so every authorize request
 * the app starts must come from {@link createAlsteadAuthRequest}.
 */
const STATE_BYTES = 32;

/** 32 random bytes from the platform's secure generator, base64url without padding (43 chars). */
export function newAuthorizeState(): string {
  return Base64Url.encode(ExpoCrypto.getRandomBytes(STATE_BYTES));
}

export function alsteadAuthorizationEndpoint(issuer: string): string {
  return `${issuer}/connect/authorize`;
}

/** An authorization-code request with PKCE (S256) and a state Alstead accepts. */
export function createAlsteadAuthRequest(input: {
  readonly clientId: string;
  readonly redirectUri: string;
}): AuthRequest {
  return new AuthRequest({
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    responseType: ResponseType.Code,
    usePKCE: true,
    codeChallengeMethod: CodeChallengeMethod.S256,
    state: newAuthorizeState(),
  });
}
