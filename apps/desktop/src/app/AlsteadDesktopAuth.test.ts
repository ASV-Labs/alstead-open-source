// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off - Tests exercise the real native loopback listener with disposable credentials.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { createAlsteadDesktopAuth, desktopAlsteadConfig } from "./AlsteadDesktopAuth.ts";
const dirs: string[] = [];
afterEach(async () => {
  for (const path of dirs.splice(0)) await NodeFSP.rm(path, { recursive: true, force: true });
});
const config = { issuer: "https://alstead.example.test", clientId: "desktop" };
const access = () =>
  `header.${Buffer.from(JSON.stringify({ iss: config.issuer, aud: "alstead-connect-relay", sub: "owner", exp: Math.floor(Date.now() / 1000) + 900 })).toString("base64url")}.signature`;
async function fixture() {
  let releaseRefresh: (() => void) | undefined;
  let refreshStarted: (() => void) | undefined;
  let holdRefresh = false;
  let opens = 0;
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "alstead-desktop-test-"));
  dirs.push(stateDir);
  let challenge = "";
  const calls: Array<{ url: string; body: URLSearchParams }> = [];
  const deps = {
    stateDir,
    encrypt: (value: string) => Buffer.from(`encrypted:${Buffer.from(value).toString("base64")}`),
    decrypt: (value: Buffer) => Buffer.from(value.toString().slice(10), "base64").toString(),
    openExternal: async (target: string) => {
      opens++;
      const url = new URL(target);
      expect(url.origin).toBe(config.issuer);
      expect(url.pathname).toBe("/connect/authorize");
      challenge = url.searchParams.get("code_challenge")!;
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      callback.search = new URLSearchParams({ state: "wrong", code: "unused" }).toString();
      expect((await fetch(callback)).status).toBe(400);
      callback.search = new URLSearchParams({
        state: url.searchParams.get("state")!,
        code: "one-use-code",
      }).toString();
      const response = await fetch(callback);
      expect(response.status).toBe(200);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = new URLSearchParams(String(init?.body));
      calls.push({ url, body });
      if (holdRefresh && body.get("grant_type") === "refresh_token") {
        refreshStarted?.();
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
      }
      if (url.endsWith("/revoke")) return Response.json({ ok: true });
      if (body.get("grant_type") === "authorization_code")
        expect(
          NodeCrypto.createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),
        ).toBe(challenge);
      return Response.json({
        access_token: access(),
        refresh_token: `rotated-refresh-${calls.length}`,
      });
    }) as typeof fetch,
  };
  return {
    deps,
    calls,
    auth: createAlsteadDesktopAuth(config, deps),
    opens: () => opens,
    hold: () => {
      holdRefresh = true;
      return new Promise<void>((resolve) => {
        refreshStarted = resolve;
      });
    },
    release: () => {
      holdRefresh = false;
      releaseRefresh?.();
    },
  };
}
describe("Alstead native desktop OAuth", () => {
  it("is opt-in and requires an exact secure issuer and registered client", () => {
    expect(desktopAlsteadConfig("", "")).toBeNull();
    for (const issuer of [
      "http://example.test",
      "https://example.test/path",
      "https://user@example.test",
      "https://example.test?x=1",
    ])
      expect(() => desktopAlsteadConfig(issuer, "desktop")).toThrow();
  });
  it("runs loopback PKCE, rejects wrong state, persists encrypted refresh only and revokes logout", async () => {
    const { auth, deps, calls } = await fixture();
    expect(await auth.signIn()).toBeTruthy();
    const saved = await NodeFSP.readFile(NodePath.join(deps.stateDir, "alstead-connect.bin"));
    expect(saved.toString()).not.toContain("rotated-refresh");
    expect(JSON.parse(deps.decrypt(saved)).access).toBeUndefined();
    await auth.signOut();
    expect(calls.at(-1)?.url).toBe(`${config.issuer}/api/connect/revoke`);
    expect(await auth.getToken()).toBeNull();
    await expect(
      NodeFSP.readFile(NodePath.join(deps.stateDir, "alstead-connect.bin")),
    ).rejects.toThrow();
  });
  it("restores with one refresh for concurrent callers and refuses another issuer's stored credential", async () => {
    const { auth, deps, calls } = await fixture();
    await auth.signIn();
    const restored = createAlsteadDesktopAuth(config, deps);
    expect((await Promise.all([restored.getToken(), restored.getToken()])).every(Boolean)).toBe(
      true,
    );
    expect(calls.filter((c) => c.body.get("grant_type") === "refresh_token")).toHaveLength(1);
    const other = createAlsteadDesktopAuth(
      { ...config, issuer: "https://other.example.test" },
      deps,
    );
    expect(await other.getToken()).toBeNull();
    expect(calls.filter((c) => c.body.get("grant_type") === "refresh_token")).toHaveLength(1);
  });
  it("cancel during restoration prevents a delayed sign-in from opening a browser", async () => {
    const f = await fixture();
    await f.auth.signIn();
    const restored = createAlsteadDesktopAuth(config, f.deps);
    const started = f.hold();
    const refresh = restored.getToken();
    await started;
    const login = restored.signIn();
    restored.cancel();
    f.release();
    await refresh;
    expect(await login).toBeNull();
    expect(f.opens()).toBe(1);
  });
  it("sign-out during restoration cannot be undone by a queued sign-in", async () => {
    const f = await fixture();
    await f.auth.signIn();
    const restored = createAlsteadDesktopAuth(config, f.deps);
    const started = f.hold();
    const refresh = restored.getToken();
    await started;
    const login = restored.signIn();
    const logout = restored.signOut();
    f.release();
    await Promise.all([refresh, logout]);
    expect(await login).toBeNull();
    expect(await restored.getToken()).toBeNull();
    expect(f.opens()).toBe(1);
  });
  it("only the newest sign-in waiting on restoration opens a browser", async () => {
    const f = await fixture();
    await f.auth.signIn();
    const restored = createAlsteadDesktopAuth(config, f.deps);
    const started = f.hold();
    const refresh = restored.getToken();
    await started;
    const first = restored.signIn();
    const second = restored.signIn();
    f.release();
    await refresh;
    expect(await first).toBeNull();
    expect(await second).toBeTruthy();
    expect(f.opens()).toBe(2);
  });
});
