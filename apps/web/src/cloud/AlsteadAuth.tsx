import { CONNECT_AUDIENCE } from "@t3tools/contracts/alsteadContract";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { AlsteadAuthContext as Context, alsteadWebConfig } from "./AlsteadAuthContext";
import { ManagedRelayAuthProvider } from "./managedAuth";
import { hasCloudPublicConfig } from "./publicConfig";

type Token = { access: string; refresh?: string | undefined; userId: string; expiresAt: number };
export default function AlsteadAuthShell({ children }: { children: ReactNode }) {
  const config = alsteadWebConfig();
  if (!config) throw new Error("Alstead auth is not configured");
  const issuer = config.issuer,
    clientId = config.clientId;
  const [session, setSession] = useState<Token | null>(null),
    [loaded, setLoaded] = useState(false);
  const [dialog, setDialog] = useState(false),
    [code, setCode] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null);
  const current = useRef<Token | null>(null),
    pending = useRef<Promise<string | null> | null>(null),
    epoch = useRef(0),
    signedOut = useRef(false),
    poll = useRef<AbortController | null>(null);
  const update = useCallback((token: Token | null) => {
    current.current = token;
    setSession(token);
  }, []);
  const accept = useCallback(
    (access: string, refresh?: string) => {
      const payload = access.split(".")[1];
      if (!payload) throw Error("Invalid Alstead token");
      const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as {
        iss?: unknown;
        aud?: unknown;
        sub?: unknown;
        exp?: unknown;
      };
      if (
        claims.iss !== issuer ||
        claims.aud !== CONNECT_AUDIENCE ||
        typeof claims.sub !== "string" ||
        typeof claims.exp !== "number" ||
        claims.exp * 1000 <= Date.now()
      )
        throw Error("Invalid Alstead identity");
      update({ access, refresh, userId: claims.sub, expiresAt: claims.exp * 1000 });
      return access;
    },
    [issuer, update],
  );
  // Two ways to a token: the desktop bridge (PKCE in the system browser, refresh in safeStorage)
  // and, in a plain tab, the device-code flow below with a refresh token held in memory. A framed
  // client has no transport of its own: Alstead never sends a Connect token over postMessage
  // (its frame tokens come from its own server), so a frame signs in like a tab.
  const getToken = useCallback(async () => {
    if (signedOut.current) return null;
    if (current.current && current.current.expiresAt > Date.now() + 60000)
      return current.current.access;
    if (!pending.current) {
      const generation = epoch.current;
      pending.current = (async () => {
        if (window.alsteadAuthBridge) {
          const token = await window.alsteadAuthBridge.getToken();
          return token && generation === epoch.current ? accept(token) : null;
        }
        const refresh = current.current?.refresh;
        if (!refresh) return null;
        const response = await fetch(`${issuer}/api/connect/token`, {
          method: "POST",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: refresh,
          }),
        });
        if (!response.ok) throw Error("Alstead session ended. Sign in again.");
        const data = (await response.json()) as { access_token: string; refresh_token: string };
        return generation === epoch.current ? accept(data.access_token, data.refresh_token) : null;
      })()
        .catch((cause: unknown) => {
          if (generation === epoch.current) update(null);
          throw cause;
        })
        .finally(() => {
          pending.current = null;
        });
    }
    return pending.current;
  }, [issuer, clientId, accept, update]);
  useEffect(() => {
    let alive = true;
    if (window.alsteadAuthBridge)
      void getToken()
        .catch(() => {
          if (alive) {
            setError("Your Alstead session could not be restored. Sign in again.");
            setDialog(true);
          }
        })
        .finally(() => {
          if (alive) setLoaded(true);
        });
    else setLoaded(true);
    return () => {
      alive = false;
      poll.current?.abort();
    };
  }, [getToken]);
  const signOut = useCallback(async () => {
    ++epoch.current;
    signedOut.current = true;
    poll.current?.abort();
    const old = current.current;
    update(null);
    if (window.alsteadAuthBridge) {
      await window.alsteadAuthBridge.signOut();
      return;
    }
    if (old?.refresh)
      await fetch(`${issuer}/api/connect/revoke`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, token: old.refresh }),
      });
  }, [issuer, clientId, update]);
  const signIn = useCallback(() => {
    signedOut.current = false;
    setDialog(true);
    setError(null);
    setCode(null);
    poll.current?.abort();
    if (window.alsteadAuthBridge) {
      const generation = ++epoch.current;
      void window.alsteadAuthBridge
        .signIn()
        .then((token) => {
          if (token && generation === epoch.current) {
            accept(token);
            setDialog(false);
          }
        })
        .catch((cause: unknown) =>
          generation === epoch.current
            ? setError(cause instanceof Error ? cause.message : "Unable to sign in. Try again.")
            : undefined,
        );
      return;
    }
    if (!clientId) {
      setError("Sign in with Alstead is not configured on this installation.");
      return;
    }
    const controller = new AbortController();
    poll.current = controller;
    const generation = ++epoch.current;
    void (async () => {
      const response = await fetch(`${issuer}/api/connect/device`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId }),
        signal: controller.signal,
      });
      if (!response.ok) throw Error("Sign in with Alstead is unavailable. Please try again.");
      const grant = (await response.json()) as {
        device_code: string;
        user_code: string;
        expires_in: number;
        interval: number;
      };
      setCode(grant.user_code);
      const until = Date.now() + Math.min(grant.expires_in, 600) * 1000;
      let interval = Math.max(5, grant.interval || 5) * 1000;
      while (Date.now() < until && !controller.signal.aborted) {
        await new Promise<void>((resolve) => setTimeout(resolve, interval));
        if (controller.signal.aborted) return;
        const result = await fetch(`${issuer}/api/connect/token`, {
          method: "POST",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: clientId,
            device_code: grant.device_code,
          }),
          signal: controller.signal,
        });
        const data = (await result.json()) as {
          error?: string;
          access_token: string;
          refresh_token: string;
        };
        if (result.ok) {
          if (generation === epoch.current) {
            accept(data.access_token, data.refresh_token);
            setDialog(false);
          }
          return;
        }
        if (data.error === "slow_down") {
          interval += 5000;
          continue;
        }
        if (data.error !== "authorization_pending")
          throw Error("Request denied or expired. Start sign-in again.");
      }
      if (!controller.signal.aborted) throw Error("Request expired. Start sign-in again.");
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "Check your connection and try again.");
    });
  }, [issuer, clientId, getToken, accept]);
  const openAccount = useCallback(() => {
    window.open(`${issuer}/workshop`, "_blank", "noopener,noreferrer");
  }, [issuer]);
  return (
    <Context.Provider
      value={{
        isLoaded: loaded,
        isSignedIn: !!session,
        userId: session?.userId ?? null,
        getToken,
        signIn,
        signOut,
        account: openAccount,
      }}
    >
      {hasCloudPublicConfig() ? (
        <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
      ) : (
        children
      )}
      <Dialog
        open={dialog}
        onOpenChange={(open) => {
          setDialog(open);
          if (!open) {
            ++epoch.current;
            poll.current?.abort();
            void window.alsteadAuthBridge?.cancel();
          }
        }}
      >
        <DialogPopup>
          <DialogTitle>Sign in with Alstead</DialogTitle>
          {code && !error ? (
            <>
              <p className="my-4">
                Open Alstead and enter this code. Approve only the request you started here.
              </p>
              <p className="my-4 text-2xl font-mono">{code}</p>
              <a
                href={`${issuer}/connect/device`}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Open Alstead sign-in
              </a>
              <p className="my-4" role="status">
                Waiting for approval…
              </p>
            </>
          ) : !error ? (
            <p role="status">
              {window.alsteadAuthBridge
                ? "Complete sign-in in your browser, then return here."
                : "Preparing your request…"}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="my-4">
              {error}
            </p>
          ) : null}
          {error ? (
            <button className="mt-4 min-h-11 rounded border px-4" onClick={signIn}>
              Try again
            </button>
          ) : null}
          <button
            className="mt-4 min-h-11 rounded border px-4"
            onClick={() => {
              ++epoch.current;
              poll.current?.abort();
              void window.alsteadAuthBridge?.cancel();
              setDialog(false);
            }}
          >
            Cancel
          </button>
        </DialogPopup>
      </Dialog>
    </Context.Provider>
  );
}
