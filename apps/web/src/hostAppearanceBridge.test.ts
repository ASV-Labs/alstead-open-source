import {
  APPEARANCE_MESSAGE,
  APPEARANCE_PROTOCOL_VERSION,
  APPEARANCE_READY_MESSAGE,
} from "@t3tools/contracts/alsteadContract";
import { describe, expect, it } from "vite-plus/test";

import type { HostAppearance } from "./hostAppearance";
import {
  createHostAppearanceBridge,
  EMBED_HOST_ORIGIN_STORAGE_KEY,
  readHostAppearanceMessage,
  resolveFramingOrigin,
  type BridgeWindow,
} from "./hostAppearanceBridge";

const ALSTEAD = "https://alstead.example";
const SELF = "http://127.0.0.1:3773";

function createFrame(options: {
  readonly referrer?: string;
  readonly session?: Record<string, string>;
  readonly storageBlocked?: boolean;
}) {
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const listeners = new Set<(event: MessageEvent) => void>();
  const session = new Map(Object.entries(options.session ?? {}));
  const applied: HostAppearance[] = [];
  const parent = {
    postMessage: (message: unknown, targetOrigin: string) => {
      posted.push({ message, targetOrigin });
    },
  };
  const win: BridgeWindow = {
    parent,
    location: { origin: SELF },
    document: { referrer: options.referrer ?? `${ALSTEAD}/` },
    sessionStorage: {
      getItem: (key) => {
        if (options.storageBlocked) throw new Error("storage blocked");
        return session.get(key) ?? null;
      },
      setItem: (key, value) => {
        if (options.storageBlocked) throw new Error("storage blocked");
        session.set(key, value);
      },
    },
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  };
  const bridge = createHostAppearanceBridge(win, (appearance) => void applied.push(appearance));
  const deliver = (event: { origin: string; source: unknown; data: unknown }) => {
    for (const listener of listeners) listener(event as MessageEvent);
  };
  const appearanceMessage = (appearance: unknown, version: unknown = APPEARANCE_PROTOCOL_VERSION) =>
    ({ type: APPEARANCE_MESSAGE, version, appearance }) as const;
  return { bridge, parent, posted, listeners, session, applied, deliver, appearanceMessage };
}

describe("resolveFramingOrigin", () => {
  it("takes the origin from the referrer Alstead's frame sends", () => {
    expect(
      resolveFramingOrigin({ referrer: `${ALSTEAD}/`, selfOrigin: SELF, rememberedOrigin: null }),
    ).toBe(ALSTEAD);
  });

  it("keeps only the origin when a referrer carries a path", () => {
    expect(
      resolveFramingOrigin({
        referrer: `${ALSTEAD}/workshop/workspace?x=1`,
        selfOrigin: SELF,
        rememberedOrigin: null,
      }),
    ).toBe(ALSTEAD);
  });

  it("falls back to the remembered origin when the frame navigated itself", () => {
    expect(
      resolveFramingOrigin({
        referrer: `${SELF}/pair`,
        selfOrigin: SELF,
        rememberedOrigin: ALSTEAD,
      }),
    ).toBe(ALSTEAD);
  });

  it("has no origin without a referrer or a memory", () => {
    expect(resolveFramingOrigin({ referrer: "", selfOrigin: SELF, rememberedOrigin: null })).toBe(
      null,
    );
    expect(
      resolveFramingOrigin({
        referrer: "not a url",
        selfOrigin: SELF,
        rememberedOrigin: "nor this",
      }),
    ).toBe(null);
  });
});

describe("readHostAppearanceMessage", () => {
  const parent = {};
  const expected = { origin: ALSTEAD, source: parent };
  const message = { type: APPEARANCE_MESSAGE, version: APPEARANCE_PROTOCOL_VERSION };

  it("accepts a well-formed message from the framing origin and window", () => {
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: parent, data: { ...message, appearance: "light" } },
        expected,
      ),
    ).toBe("light");
  });

  it("ignores a message from another origin", () => {
    expect(
      readHostAppearanceMessage(
        {
          origin: "https://evil.example",
          source: parent,
          data: { ...message, appearance: "light" },
        },
        expected,
      ),
    ).toBe(null);
  });

  it("ignores a message from a window other than the parent, even on the right origin", () => {
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: {}, data: { ...message, appearance: "light" } },
        expected,
      ),
    ).toBe(null);
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: parent, data: { ...message, appearance: "light" } },
        { origin: ALSTEAD, source: null },
      ),
    ).toBe(null);
  });

  it("ignores another protocol version", () => {
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: parent, data: { ...message, version: 2, appearance: "light" } },
        expected,
      ),
    ).toBe(null);
  });

  it("ignores other message types and unknown appearances", () => {
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: parent, data: { ...message, type: APPEARANCE_READY_MESSAGE } },
        expected,
      ),
    ).toBe(null);
    expect(
      readHostAppearanceMessage(
        { origin: ALSTEAD, source: parent, data: { ...message, appearance: "sepia" } },
        expected,
      ),
    ).toBe(null);
    expect(
      readHostAppearanceMessage({ origin: ALSTEAD, source: parent, data: null }, expected),
    ).toBe(null);
  });
});

describe("createHostAppearanceBridge", () => {
  it("posts ready once per load, to the framing origin only, after listening", () => {
    const frame = createFrame({});
    expect(frame.bridge?.origin).toBe(ALSTEAD);

    frame.bridge?.start();
    frame.bridge?.start();
    frame.bridge?.stop();
    frame.bridge?.start();

    expect(frame.posted).toEqual([
      {
        message: { type: APPEARANCE_READY_MESSAGE, version: APPEARANCE_PROTOCOL_VERSION },
        targetOrigin: ALSTEAD,
      },
    ]);
    expect(frame.listeners.size).toBe(1);
    expect(frame.session.get(EMBED_HOST_ORIGIN_STORAGE_KEY)).toBe(ALSTEAD);
  });

  it("applies an appearance from the parent on the framing origin", () => {
    const frame = createFrame({});
    frame.bridge?.start();

    frame.deliver({
      origin: ALSTEAD,
      source: frame.parent,
      data: frame.appearanceMessage("light"),
    });
    frame.deliver({ origin: ALSTEAD, source: frame.parent, data: frame.appearanceMessage("dark") });

    expect(frame.applied).toEqual(["light", "dark"]);
  });

  it("drops messages that fail the origin, source or version check", () => {
    const frame = createFrame({});
    frame.bridge?.start();

    frame.deliver({
      origin: "https://evil.example",
      source: frame.parent,
      data: frame.appearanceMessage("light"),
    });
    frame.deliver({ origin: ALSTEAD, source: {}, data: frame.appearanceMessage("light") });
    frame.deliver({
      origin: ALSTEAD,
      source: frame.parent,
      data: frame.appearanceMessage("light", 0),
    });

    expect(frame.applied).toEqual([]);
  });

  it("stops listening when stopped", () => {
    const frame = createFrame({});
    frame.bridge?.start();
    frame.bridge?.stop();

    frame.deliver({
      origin: ALSTEAD,
      source: frame.parent,
      data: frame.appearanceMessage("light"),
    });

    expect(frame.applied).toEqual([]);
    expect(frame.listeners.size).toBe(0);
  });

  it("uses the remembered origin after the frame navigated itself", () => {
    const frame = createFrame({
      referrer: `${SELF}/settings`,
      session: { [EMBED_HOST_ORIGIN_STORAGE_KEY]: ALSTEAD },
    });

    frame.bridge?.start();

    expect(frame.posted.map((entry) => entry.targetOrigin)).toEqual([ALSTEAD]);
  });

  it("does nothing without a trusted framing origin", () => {
    expect(createFrame({ referrer: "" }).bridge).toBe(null);
    expect(createFrame({ referrer: `${SELF}/` }).bridge).toBe(null);
    expect(createFrame({ referrer: "", storageBlocked: true }).bridge).toBe(null);
  });

  it("still speaks to the referrer when session storage is blocked", () => {
    const frame = createFrame({ storageBlocked: true });

    frame.bridge?.start();

    expect(frame.posted.map((entry) => entry.targetOrigin)).toEqual([ALSTEAD]);
  });
});
