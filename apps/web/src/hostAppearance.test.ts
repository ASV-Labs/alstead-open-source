import { describe, expect, it } from "vite-plus/test";

import { EMBED_HOST_STORAGE_KEY, startEmbedHost } from "./hostAppearance";

function createPage(options: {
  readonly href: string;
  readonly framed: boolean;
  readonly session?: Record<string, string>;
  readonly storageBlocked?: boolean;
}) {
  const session = new Map(Object.entries(options.session ?? {}));
  const replacedUrls: string[] = [];
  const dataset: Record<string, string | undefined> = {};
  const page = {
    location: { href: options.href },
    history: {
      state: { key: "router-state" },
      replaceState: (_state: unknown, _title: string, url: string) => {
        replacedUrls.push(url);
        page.location.href = url;
      },
    },
    sessionStorage: {
      getItem: (key: string) => {
        if (options.storageBlocked) throw new Error("storage blocked");
        return session.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (options.storageBlocked) throw new Error("storage blocked");
        session.set(key, value);
      },
    },
    document: { documentElement: { dataset } },
    self: undefined as unknown,
    top: undefined as unknown,
  };
  page.self = page;
  page.top = options.framed ? {} : page;
  return {
    start: () => startEmbedHost(page as unknown as Window),
    get href() {
      return page.location.href;
    },
    replacedUrls,
    dataset,
    session,
  };
}

const PAIRING_HASH = "#token=pair-123&label=Studio";

describe("startEmbedHost", () => {
  it("turns the Alstead look on in a frame that asks for it, keeping the hash", () => {
    const page = createPage({
      href: `http://127.0.0.1:3773/?embed=alstead${PAIRING_HASH}`,
      framed: true,
    });

    expect(page.start()).toBe("alstead");
    expect(page.dataset.host).toBe("alstead");
    expect(page.replacedUrls).toEqual([`http://127.0.0.1:3773/${PAIRING_HASH}`]);
    expect(page.session.get(EMBED_HOST_STORAGE_KEY)).toBe("alstead");
  });

  it("removes only the embed parameter", () => {
    const page = createPage({
      href: "http://127.0.0.1:3773/pair?host=a&embed=alstead&label=b#token=x",
      framed: true,
    });

    page.start();

    expect(page.href).toBe("http://127.0.0.1:3773/pair?host=a&label=b#token=x");
  });

  it("leaves a top-level tab with the parameter untouched", () => {
    const href = `http://127.0.0.1:3773/?embed=alstead${PAIRING_HASH}`;
    const page = createPage({ href, framed: false });

    expect(page.start()).toBeNull();
    expect(page.dataset.host).toBeUndefined();
    expect(page.href).toBe(href);
    expect(page.session.size).toBe(0);
  });

  it("keeps the stock look in a frame without the parameter", () => {
    const page = createPage({ href: `http://127.0.0.1:3773/${PAIRING_HASH}`, framed: true });

    expect(page.start()).toBeNull();
    expect(page.dataset.host).toBeUndefined();
    expect(page.replacedUrls).toEqual([]);
  });

  it("keeps the look when the same frame reloads without the parameter", () => {
    const page = createPage({
      href: "http://127.0.0.1:3773/settings",
      framed: true,
      session: { [EMBED_HOST_STORAGE_KEY]: "alstead" },
    });

    expect(page.start()).toBe("alstead");
    expect(page.dataset.host).toBe("alstead");
    expect(page.replacedUrls).toEqual([]);
  });

  it("ignores other embed values", () => {
    const href = "http://127.0.0.1:3773/?embed=other";
    const page = createPage({ href, framed: true });

    expect(page.start()).toBeNull();
    expect(page.href).toBe(href);
  });

  it("still honours the parameter when session storage is blocked", () => {
    const page = createPage({
      href: "http://127.0.0.1:3773/?embed=alstead",
      framed: true,
      storageBlocked: true,
    });

    expect(page.start()).toBe("alstead");
    expect(page.href).toBe("http://127.0.0.1:3773/");
  });
});
