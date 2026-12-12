const CONNECT_LOOPBACK_CALLBACK_PATH = "/callback";

/**
 * Redirect URI for the CLI's local callback listener during Sign in with Alstead.
 * Must stay in sync with the redirect URI registered on Alstead's CLI client.
 */
export function connectLoopbackRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}${CONNECT_LOOPBACK_CALLBACK_PATH}`;
}
