import { CONNECT_AUDIENCE } from "@t3tools/contracts/alsteadContract";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { signInFallbackRedirect, signInRedirect } from "./AlsteadAuthConfig";
import { alsteadAuthorizationEndpoint, createAlsteadAuthRequest } from "./alsteadAuthorizeRequest";
import { decodeJwtPayload } from "./alsteadJwt";
import {
  accessTokenWhileUnrefreshed,
  AlsteadTokenUnavailableError,
  isAuthoritativeTokenRejection,
  planRefreshFailure,
  TOKEN_REQUEST_TIMEOUT_MS,
  tokenEndpointError,
} from "./alsteadTokenRefresh";
import { alsteadSignInConfig } from "./publicConfig";

export function alsteadAuthConfig() {
  return alsteadSignInConfig();
}
type Session = { access: string; refresh: string; userId: string; expiresAt: number };
type RefreshRetry = {
  attempt: number;
  notBefore: number;
  timer: ReturnType<typeof setTimeout> | null;
};
export type AlsteadAuth = {
  error: string | null;
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
  getToken: () => Promise<string | null>;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
};
const Context = createContext<AlsteadAuth | null>(null);
const storageKey = "alstead.connect.session";

/** What a build without Sign in with Alstead sees: settled and signed out. */
const SIGNED_OUT: AlsteadAuth = {
  error: null,
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  getToken: () => Promise.resolve(null),
  signIn: () => Promise.reject(new Error("This build has no Sign in with Alstead.")),
  signOut: () => Promise.resolve(),
};

export function useAlsteadAuth() {
  const auth = useContext(Context);
  if (!auth) throw new Error("Alstead auth provider missing");
  return auth;
}

/**
 * The signed-in Alstead account, or a settled signed-out state when the build
 * has no Sign in with Alstead (no provider is mounted then). Safe anywhere.
 */
export function useConnectAuth(): AlsteadAuth {
  return useContext(Context) ?? SIGNED_OUT;
}

export function AlsteadAuthProvider({ children }: { children: ReactNode }) {
  const config = alsteadAuthConfig();
  if (!config) throw new Error("Alstead auth not configured");
  const [session, setSession] = useState<Session | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<Session | null>(null);
  const pending = useRef<Promise<string | null> | null>(null);
  const generation = useRef(0);
  const latestRefresh = useRef<string | null>(null);
  // Backoff after a transient refresh failure: no refresh before notBefore, and a timer that
  // tries again then. Reset by a successful refresh, sign-in and sign-out.
  const retry = useRef<RefreshRetry>({ attempt: 0, notBefore: 0, timer: null });
  const retryNow = useRef<() => void>(() => {});
  const update = useCallback((value: Session | null) => {
    current.current = value;
    setSession(value);
  }, []);
  const clearRetry = useCallback(() => {
    if (retry.current.timer) clearTimeout(retry.current.timer);
    retry.current = { attempt: 0, notBefore: 0, timer: null };
  }, []);
  const issuer = config.issuer,
    clientId = config.clientId;
  const { redirectUri, preferUniversalLinks } = signInRedirect(config, {
    os: Platform.OS,
    version: Platform.Version,
  });
  const exchange = useCallback(
    async (body: Record<string, string>, epoch: number) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TOKEN_REQUEST_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetch(`${issuer}/api/connect/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...body, client_id: clientId }).toString(),
          signal: controller.signal,
        });
      } catch {
        // No answer at all: offline, DNS, TLS, or the timeout above.
        throw new AlsteadTokenUnavailableError();
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) throw tokenEndpointError(response.status);
      const result = (await response.json()) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
      };
      if (
        typeof result.access_token !== "string" ||
        typeof result.refresh_token !== "string" ||
        typeof result.expires_in !== "number"
      )
        throw new Error("Invalid Alstead response");
      const claims = decodeJwtPayload<{
        sub?: unknown;
        iss?: unknown;
        aud?: unknown;
      }>(result.access_token);
      if (
        typeof claims.sub !== "string" ||
        claims.iss !== issuer ||
        claims.aud !== CONNECT_AUDIENCE
      )
        throw new Error("Invalid Alstead identity");
      if (epoch !== generation.current) return null;
      latestRefresh.current = result.refresh_token;
      const next = {
        access: result.access_token,
        refresh: result.refresh_token,
        userId: claims.sub,
        expiresAt: Date.now() + Math.min(900, result.expires_in) * 1000,
      };
      // The account is stored with the refresh token so a cold start can restore the session
      // before Alstead answers, and keep it through a refresh that fails transiently.
      await SecureStore.setItemAsync(
        storageKey,
        JSON.stringify({ issuer, clientId, refresh: next.refresh, userId: next.userId }),
        { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
      );
      if (epoch !== generation.current) {
        await SecureStore.deleteItemAsync(storageKey);
        return null;
      }
      setError(null);
      update(next);
      return next.access;
    },
    [issuer, clientId, update],
  );
  /**
   * One refresh at a time. Only Alstead refusing the refresh token signs out; any other failure
   * keeps the session (and with it the account's computers and push) and retries with backoff.
   */
  const refreshSession = useCallback(
    (refreshToken: string, epoch: number) => {
      if (!pending.current)
        pending.current = exchange(
          { grant_type: "refresh_token", refresh_token: refreshToken },
          epoch,
        )
          .then(
            (token) => {
              if (epoch === generation.current) clearRetry();
              return token;
            },
            (cause: unknown) => {
              if (epoch !== generation.current) throw cause;
              const plan = planRefreshFailure({
                cause,
                attempt: retry.current.attempt,
                now: Date.now(),
              });
              if (plan.kind === "sign_out") {
                clearRetry();
                latestRefresh.current = null;
                update(null);
                void SecureStore.deleteItemAsync(storageKey).catch(() => {});
                setError("Your Alstead sign-in has ended. Sign in again.");
                throw cause;
              }
              if (retry.current.timer) clearTimeout(retry.current.timer);
              retry.current = {
                attempt: plan.attempt,
                notBefore: plan.notBefore,
                timer: setTimeout(
                  () => {
                    retry.current.timer = null;
                    retryNow.current();
                  },
                  Math.max(0, plan.notBefore - Date.now()),
                ),
              };
              throw cause;
            },
          )
          .finally(() => {
            pending.current = null;
          });
      return pending.current;
    },
    [exchange, clearRetry, update],
  );
  useEffect(() => {
    retryNow.current = () => {
      const refreshToken = current.current?.refresh ?? latestRefresh.current;
      if (refreshToken) void refreshSession(refreshToken, generation.current).catch(() => {});
    };
  }, [refreshSession]);
  useEffect(() => () => clearRetry(), [clearRetry]);
  const getToken = useCallback(async () => {
    const active = current.current;
    if (!active) return null;
    const now = Date.now();
    if (active.expiresAt > now + 60000) return active.access;
    if (!pending.current && now < retry.current.notBefore) {
      // Backing off after a transient failure; the retry timer refreshes when it is time.
      const usable = accessTokenWhileUnrefreshed(active, now);
      if (usable) return usable;
      throw new AlsteadTokenUnavailableError();
    }
    try {
      return await refreshSession(active.refresh, generation.current);
    } catch (cause: unknown) {
      if (isAuthoritativeTokenRejection(cause)) throw cause;
      const usable = accessTokenWhileUnrefreshed(active, Date.now());
      if (usable) return usable;
      throw cause;
    }
  }, [refreshSession]);
  useEffect(() => {
    let alive = true;
    const epoch = generation.current;
    void (async () => {
      try {
        const saved = await SecureStore.getItemAsync(storageKey);
        if (!saved || !alive || epoch !== generation.current) return;
        const data = JSON.parse(saved) as {
          issuer?: unknown;
          clientId?: unknown;
          refresh?: unknown;
          userId?: unknown;
        };
        if (
          data.issuer !== issuer ||
          data.clientId !== clientId ||
          typeof data.refresh !== "string"
        )
          return;
        latestRefresh.current = data.refresh;
        if (typeof data.userId === "string") {
          // Signed in from the start; the first refresh runs in the background, and only
          // Alstead refusing it signs out.
          update({ access: "", refresh: data.refresh, userId: data.userId, expiresAt: 0 });
          void refreshSession(data.refresh, epoch).catch(() => {});
          return;
        }
        // Stored by an older build without the account: signed in once Alstead answers. A
        // transient failure retries with backoff instead of asking to sign in again.
        await refreshSession(data.refresh, epoch).catch(() => {});
      } catch {
        if (alive) {
          update(null);
          setError("Your Alstead session could not be restored. Sign in again.");
        }
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [issuer, clientId, refreshSession, update]);
  // Set once an Android sign-in on the https redirect came back empty; the rest of this run signs
  // in with the scheme redirect instead of dead-ending again.
  const httpsRedirectFailed = useRef(false);
  const schemeRedirectUri = config.redirectUri;
  const verifiedRedirectUri = config.verifiedRedirectUri;
  const signIn = useCallback(async () => {
    setError(null);
    await pending.current?.catch(() => {});
    clearRetry();
    const epoch = ++generation.current;
    const prompt = async (redirect: {
      readonly redirectUri: string;
      readonly preferUniversalLinks: boolean;
    }) => {
      const request = createAlsteadAuthRequest({ clientId, redirectUri: redirect.redirectUri });
      const result = await request.promptAsync(
        { authorizationEndpoint: alsteadAuthorizationEndpoint(issuer) },
        // iOS completes an https callback only through a universal link the app is entitled to.
        { preferUniversalLinks: redirect.preferUniversalLinks },
      );
      return { redirect, request, result };
    };
    let attempt = await prompt(
      httpsRedirectFailed.current
        ? { redirectUri: schemeRedirectUri, preferUniversalLinks: false }
        : { redirectUri, preferUniversalLinks },
    );
    const fallback = signInFallbackRedirect(
      {
        redirectUri: schemeRedirectUri,
        ...(verifiedRedirectUri ? { verifiedRedirectUri } : {}),
      },
      { os: Platform.OS },
      { redirectUri: attempt.redirect.redirectUri, resultType: attempt.result.type },
    );
    if (fallback && epoch === generation.current) {
      httpsRedirectFailed.current = true;
      attempt = await prompt(fallback);
    }
    const { request, result } = attempt;
    if (result.type === "cancel" || result.type === "dismiss") return;
    if (result.type === "error") {
      const detail = result.params?.error_description || result.error?.message;
      throw new Error(
        detail ||
          "Alstead sign-in could not be completed. Check prelaunch invite status or try again.",
      );
    }
    if (result.type !== "success" || !result.params.code || !request.codeVerifier) {
      const detail = "params" in result ? result.params?.error_description : undefined;
      throw new Error(detail || "Sign-in was not completed. Please try again.");
    }
    await exchange(
      {
        grant_type: "authorization_code",
        code: result.params.code,
        code_verifier: request.codeVerifier,
        redirect_uri: attempt.redirect.redirectUri,
      },
      epoch,
    );
  }, [
    clientId,
    redirectUri,
    schemeRedirectUri,
    verifiedRedirectUri,
    preferUniversalLinks,
    issuer,
    exchange,
    clearRetry,
  ]);
  const signOut = useCallback(async () => {
    setError(null);
    clearRetry();
    ++generation.current;
    const old = current.current;
    update(null);
    await pending.current?.catch(() => {});
    await SecureStore.deleteItemAsync(storageKey);
    const refresh = old?.refresh ?? latestRefresh.current;
    latestRefresh.current = null;
    if (refresh) {
      const response = await fetch(`${issuer}/api/connect/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, token: refresh }),
      });
      if (!response.ok)
        throw new Error("Signed out on this device. Server revocation could not be confirmed.");
    }
  }, [issuer, clientId, update, clearRetry]);
  const userId = session?.userId ?? null;
  const value = useMemo<AlsteadAuth>(
    () => ({
      error,
      isLoaded: loaded,
      isSignedIn: userId !== null,
      userId,
      getToken,
      signIn,
      signOut,
    }),
    [error, loaded, userId, getToken, signIn, signOut],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
