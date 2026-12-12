// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Native OAuth loopback owns its abort timer and compares signed JWT epoch seconds at the encrypted credential boundary.
import { CONNECT_AUDIENCE } from "@t3tools/contracts/alsteadContract";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export type DesktopAlsteadConfig = { issuer: string; clientId: string };
export function desktopAlsteadConfig(
  issuer: string,
  clientId: string,
): DesktopAlsteadConfig | null {
  if (!issuer) return null;
  const url = new URL(issuer);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(clientId)
  )
    throw Error("Invalid Alstead desktop configuration");
  return { issuer: url.origin, clientId };
}
type Token = { access: string; refresh: string; userId: string; expiresAt: number };
type Dependencies = {
  stateDir: string;
  openExternal: (url: string) => Promise<unknown>;
  encrypt: (value: string) => Buffer;
  decrypt: (value: Buffer) => string;
  fetch?: typeof fetch;
};
export function createAlsteadDesktopAuth(config: DesktopAlsteadConfig, deps: Dependencies) {
  const path = NodePath.join(deps.stateDir, "alstead-connect.bin");
  const request = deps.fetch ?? fetch;
  let current: Token | null = null;
  let pending: Promise<string | null> | null = null;
  let controller: AbortController | null = null;
  let generation = 0;
  let signedOut = false;
  let latestRefresh: string | null = null;
  const exchange = async (body: Record<string, string>, epoch: number) => {
    const response = await request(`${config.issuer}/api/connect/token`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...body, client_id: config.clientId }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("Alstead session ended. Sign in again.");
    const data = (await response.json()) as { access_token?: unknown; refresh_token?: unknown };
    if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string")
      throw Error("Invalid Alstead response");
    const claims = JSON.parse(
      Buffer.from(data.access_token.split(".")[1] ?? "", "base64url").toString(),
    ) as { iss?: unknown; aud?: unknown; sub?: unknown; exp?: unknown };
    if (
      claims.iss !== config.issuer ||
      claims.aud !== CONNECT_AUDIENCE ||
      typeof claims.sub !== "string" ||
      typeof claims.exp !== "number" ||
      claims.exp * 1000 <= Date.now()
    )
      throw Error("Invalid Alstead identity");
    if (epoch !== generation) return null;
    latestRefresh = data.refresh_token;
    const token = {
      access: data.access_token,
      refresh: data.refresh_token,
      userId: claims.sub,
      expiresAt: claims.exp * 1000,
    };
    const encrypted = deps.encrypt(JSON.stringify({ ...config, refresh: token.refresh }));
    await NodeFSP.mkdir(deps.stateDir, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(`${path}.tmp`, encrypted, { mode: 0o600 });
    await NodeFSP.rename(`${path}.tmp`, path);
    if (epoch !== generation) {
      await NodeFSP.rm(path, { force: true });
      return null;
    }
    current = token;
    return token.access;
  };
  const getToken = async () => {
    if (signedOut) return null;
    if (current && current.expiresAt > Date.now() + 60000) return current.access;
    if (!pending) {
      const epoch = generation;
      pending = (async () => {
        let refresh = current?.refresh;
        if (!refresh) {
          let saved: Buffer;
          try {
            saved = await NodeFSP.readFile(path);
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw cause;
          }
          const stored = JSON.parse(deps.decrypt(saved)) as Record<string, unknown>;
          if (
            stored.issuer !== config.issuer ||
            stored.clientId !== config.clientId ||
            typeof stored.refresh !== "string"
          )
            return null;
          refresh = stored.refresh;
          latestRefresh = refresh;
        }
        return exchange({ grant_type: "refresh_token", refresh_token: refresh }, epoch);
      })()
        .catch((cause: unknown) => {
          current = null;
          throw cause;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  };
  const cancel = () => {
    ++generation;
    controller?.abort();
    controller = null;
  };
  const signIn = async () => {
    cancel();
    const epoch = generation;
    await pending?.catch(() => {});
    if (epoch !== generation) return null;
    signedOut = false;
    const abort = new AbortController();
    controller = abort;
    const verifier = NodeCrypto.randomBytes(32).toString("base64url");
    const state = NodeCrypto.randomBytes(32).toString("base64url");
    let resolveCode!: (value: string) => void;
    let rejectCode!: (error: Error) => void;
    const received = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });
    // Attach a rejection handler before opening the system browser.
    void received.catch(() => {});
    const server = NodeHttp.createServer((req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        res.writeHead(400);
        res.end("Invalid sign-in callback.");
        return;
      }
      const code = url.searchParams.get("code");
      if (
        req.method !== "GET" ||
        url.pathname !== "/callback" ||
        url.searchParams.get("state") !== state ||
        !code
      ) {
        res.writeHead(400);
        res.end("Invalid sign-in callback.");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      });
      res.end(
        "<!doctype html><title>Alstead sign-in</title><h1>Return to Workshop</h1><p>Your app is completing sign-in. You can close this window.</p>",
      );
      resolveCode(code);
    });
    const timeout = setTimeout(() => rejectCode(Error("Sign-in timed out. Try again.")), 600000);
    const onAbort = () => rejectCode(Error("Sign-in cancelled."));
    abort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Unable to start sign-in callback");
      const redirect = `http://127.0.0.1:${address.port}/callback`;
      const url = new URL("/connect/authorize", config.issuer);
      url.search = new URLSearchParams({
        client_id: config.clientId,
        response_type: "code",
        redirect_uri: redirect,
        code_challenge: NodeCrypto.createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state,
      }).toString();
      await deps.openExternal(url.toString());
      const code = await received;
      if (abort.signal.aborted || epoch !== generation) return null;
      pending = exchange(
        { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect },
        epoch,
      ).finally(() => {
        pending = null;
      });
      return await pending;
    } finally {
      clearTimeout(timeout);
      abort.signal.removeEventListener("abort", onAbort);
      server.close();
      if (controller === abort) controller = null;
    }
  };
  const signOut = async () => {
    cancel();
    signedOut = true;
    const old = current;
    current = null;
    await pending?.catch(() => {});
    await NodeFSP.rm(path, { force: true });
    const refresh = old?.refresh ?? latestRefresh;
    latestRefresh = null;
    if (refresh) {
      const response = await request(`${config.issuer}/api/connect/revoke`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: config.clientId, token: refresh }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok)
        throw Error("Signed out locally. Server revocation could not be confirmed.");
    }
  };
  return { getToken, signIn, signOut, cancel };
}
